#!/usr/bin/env python3
"""Q2 placement cost bench: the C1 Python sidecar (spike C, hivecommons/hive#21411).

Starts [server.py](../server.py) as a real subprocess, as it would run next to the shared
transcription service, and measures, on the synthetic cost fixture from
[gen_synth.py](gen_synth.py):

- startup: wall time from process spawn to the first 200 from `GET /healthz`. The server binds
  only after the model is loaded, so this includes the interpreter, the Python imports
  (numpy, onnxruntime, transformers) and the model load.
- model load: an in-process `Detector()` construction, the model-load component of startup.
- per-utterance latency: client wall time per `POST /turn-complete` (the round trip quorum
  would pay) and the server-side `latency_ms` the response reports (Whisper front end plus
  int8 inference).
- memory: the server's resident set after startup and its peak (`VmHWM`) after the run.
- CPU: the server process's user+system time across the measured calls.

Usage: python bench_sidecar.py --model PATH --fixture DIR [--json OUT] [--port N]
       [--warmup N] [--calls N]
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS_DIR = os.path.normpath(os.path.join(HERE, ".."))
SERVER = os.path.join(TOOLS_DIR, "server.py")
# Linux USER_HZ: /proc/<pid>/stat times are counted in these units (100 on every runner).
CLK_TCK = float(os.sysconf("SC_CLK_TCK"))
STARTUP_TIMEOUT_S = 240.0
POLL_INTERVAL_S = 0.05
DEFAULT_PORT = 18181
DEFAULT_WARMUP = 10
DEFAULT_CALLS = 30
BYTES_PER_SAMPLE = 2
SAMPLE_RATE = 16_000
PAUSE_BYTES = int(0.1 * SAMPLE_RATE) * BYTES_PER_SAMPLE


def proc_status_kb(pid: int) -> dict[str, int]:
    """VmRSS and VmHWM from /proc/<pid>/status, in kB; empty when unreadable."""
    values: dict[str, int] = {}
    try:
        with open(f"/proc/{pid}/status", encoding="ascii") as handle:
            for line in handle:
                for key in ("VmRSS", "VmHWM"):
                    if line.startswith(f"{key}:"):
                        values[key] = int(line.split()[1])
    except OSError:
        pass
    return values


def proc_cpu_seconds(pid: int) -> float:
    """The process's user+system CPU time, from /proc/<pid>/stat."""
    with open(f"/proc/{pid}/stat", encoding="ascii") as handle:
        stat = handle.read()
    # The comm field can contain spaces and parens; everything after the last ')' restarts
    # at field 3 (state), so utime (field 14) and stime (field 15) are indexes 11 and 12.
    fields = stat[stat.rindex(")") + 1 :].split()
    return (int(fields[11]) + int(fields[12])) / CLK_TCK


def get_json(url: str, timeout: float) -> dict:
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.load(response)


def post_pcm(url: str, body: bytes) -> dict:
    request = urllib.request.Request(
        url, data=body, headers={"Content-Type": "application/octet-stream"}
    )
    with urllib.request.urlopen(request, timeout=60.0) as response:
        return json.load(response)


def percentile(values: list[float], fraction: float) -> float:
    ordered = sorted(values)
    index = min(len(ordered) - 1, round(fraction * (len(ordered) - 1)))
    return ordered[index]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model", required=True)
    parser.add_argument("--fixture", required=True)
    parser.add_argument("--json", help="write the results here as JSON")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--warmup", type=int, default=DEFAULT_WARMUP)
    parser.add_argument("--calls", type=int, default=DEFAULT_CALLS)
    args = parser.parse_args()

    phrases: list[tuple[str, bytes]] = []
    for path in sorted(glob.glob(os.path.join(args.fixture, "phrase-*.raw"))):
        with open(path, "rb") as handle:
            # The pause quorum would wait before deciding, as score.py probes.
            phrases.append((os.path.basename(path), handle.read() + b"\x00" * PAUSE_BYTES))
    if not phrases:
        sys.exit(f"no phrase-*.raw in {args.fixture}")

    base = f"http://{args.host}:{args.port}"
    started = time.perf_counter()
    server = subprocess.Popen(
        [
            sys.executable,
            SERVER,
            "--model",
            args.model,
            "--host",
            args.host,
            "--port",
            str(args.port),
        ]
    )
    try:
        while True:
            if server.poll() is not None:
                sys.exit(f"sidecar exited with {server.returncode} during startup")
            try:
                get_json(f"{base}/healthz", timeout=2.0)
                break
            except OSError:  # URLError, ConnectionRefusedError, socket timeouts
                if time.perf_counter() - started > STARTUP_TIMEOUT_S:
                    sys.exit(f"sidecar not healthy after {STARTUP_TIMEOUT_S:.0f} s")
                time.sleep(POLL_INTERVAL_S)
        startup_ms = (time.perf_counter() - started) * 1000.0
        rss_after_startup_kb = proc_status_kb(server.pid).get("VmRSS")

        # The model-load component of startup, in isolation.
        sys.path.insert(0, TOOLS_DIR)
        from server import Detector  # noqa: E402 (path set after startup on purpose)

        load_started = time.perf_counter()
        Detector(args.model)
        model_load_ms = (time.perf_counter() - load_started) * 1000.0

        for _ in range(args.warmup):
            post_pcm(f"{base}/turn-complete", phrases[0][1])
        cpu_before = proc_cpu_seconds(server.pid)
        roundtrips_ms: list[float] = []
        server_latencies_ms: list[float] = []
        sanity_probability = None
        for _, body in phrases:
            for _ in range(args.calls):
                request_started = time.perf_counter()
                reply = post_pcm(f"{base}/turn-complete", body)
                roundtrips_ms.append((time.perf_counter() - request_started) * 1000.0)
                server_latencies_ms.append(reply["latency_ms"])
                if sanity_probability is None:
                    sanity_probability = reply["probability"]
        cpu_after = proc_cpu_seconds(server.pid)
        total_calls = args.calls * len(phrases)
        peak_rss_kb = proc_status_kb(server.pid).get("VmHWM")

        result = {
            "placement": "C1 sidecar (Python onnxruntime, HTTP)",
            "startup_ms": round(startup_ms, 3),
            "model_load_ms": round(model_load_ms, 3),
            "calls": total_calls,
            "phrases": len(phrases),
            "per_call_p50_ms": round(percentile(roundtrips_ms, 0.5), 3),
            "per_call_p95_ms": round(percentile(roundtrips_ms, 0.95), 3),
            "server_latency_p50_ms": round(percentile(server_latencies_ms, 0.5), 3),
            "cpu_ms_per_call": round((cpu_after - cpu_before) * 1000.0 / total_calls, 3),
            "rss_after_startup_mb": (
                round(rss_after_startup_kb / 1024.0, 1)
                if rss_after_startup_kb is not None
                else None
            ),
            "peak_rss_mb": (
                round(peak_rss_kb / 1024.0, 1) if peak_rss_kb is not None else None
            ),
            "sanity_probability": sanity_probability,
            "note": (
                "per-call is the HTTP round trip; server_latency is the Whisper front end "
                "plus int8 inference inside the sidecar"
            ),
        }
        if args.json:
            with open(args.json, "w", encoding="utf-8") as handle:
                json.dump(result, handle, indent=2)
                handle.write("\n")
        print(json.dumps(result, indent=2))
    finally:
        server.terminate()
        try:
            server.wait(timeout=10.0)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()


if __name__ == "__main__":
    main()
