#!/usr/bin/env python3
"""smart-turn v3 sidecar for Spike C (hivecommons/hive#21411).

Scores whether a speaker has finished their turn, over HTTP, next to the shared transcription
service. This is C1 from RFC hivecommons/hive#21408: the model runs in Python where
`onnxruntime` and HuggingFace's `WhisperFeatureExtractor` already exist, instead of adding ONNX
Runtime to the single-file quorum bundle or the companion app.

Wire format:

    POST /turn-complete
    Content-Type: application/octet-stream
    body: raw mono 16 kHz s16le PCM, the turn audio so far (the last 8 s are used)

    200 {"complete": bool, "probability": float, "latency_ms": float, "model": "..."}

    GET /healthz -> {"ok": true, "model": "..."}

The model is smart-turn-v3.2-cpu.onnx (BSD-2-Clause, pipecat-ai/smart-turn-v3). Fetch it with
`fetch-model.sh`; it is not committed. Preprocessing follows the upstream `inference.py`:
left-pad to 8 s, then Whisper's feature extractor with `chunk_length=8` and `do_normalize=True`.
Left padding matters: it puts the end of the turn at the end of the window, which is what the
model was trained on. Right padding makes almost every input look complete.

This service is opt-in tooling. See README.md: on the only fixture available (synthetic TTS) the
detector fails the "without more false cut-ins" bar, so nothing calls it by default yet.
"""

from __future__ import annotations

import argparse
import json
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort
from transformers import WhisperFeatureExtractor

SAMPLE_RATE = 16_000
WINDOW_S = 8
WINDOW_SAMPLES = SAMPLE_RATE * WINDOW_S
BYTES_PER_SAMPLE = 2
# Accept up to 32 s; only the last 8 s are scored. Larger bodies are refused rather than buffered.
MAX_BODY_BYTES = 32 * SAMPLE_RATE * BYTES_PER_SAMPLE
DEFAULT_MODEL = "smart-turn-v3.2-cpu.onnx"
DEFAULT_THRESHOLD = 0.5
DEFAULT_PORT = 8081
MODEL_ID = "smart-turn-v3.2-cpu"


def pad_left(audio: np.ndarray, samples: int = WINDOW_SAMPLES) -> np.ndarray:
    """Truncate to the last `samples` or zero-pad on the left, as upstream inference.py does."""
    audio = np.asarray(audio, dtype=np.float32)
    if audio.shape[0] > samples:
        return audio[-samples:]
    if audio.shape[0] < samples:
        return np.pad(audio, (samples - audio.shape[0], 0), mode="constant")
    return audio


def pcm_to_float(body: bytes) -> np.ndarray:
    """Raw mono s16le to float32 in [-1, 1). Raises ValueError on an empty or odd body."""
    if not body:
        raise ValueError("empty body")
    if len(body) % BYTES_PER_SAMPLE:
        raise ValueError("odd byte count; body must be whole s16le samples")
    return np.frombuffer(body, dtype="<i2").astype(np.float32) / 32768.0


class Detector:
    def __init__(self, model_path: str, threshold: float = DEFAULT_THRESHOLD) -> None:
        if not os.path.isfile(model_path):
            raise FileNotFoundError(
                f"{model_path} not found; run fetch-model.sh first"
            )
        options = ort.SessionOptions()
        options.inter_op_num_threads = 1
        options.intra_op_num_threads = 1
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(
            model_path, sess_options=options, providers=["CPUExecutionProvider"]
        )
        self.features = WhisperFeatureExtractor(chunk_length=WINDOW_S)
        self.threshold = threshold

    def features_for(self, audio: np.ndarray) -> np.ndarray:
        window = pad_left(audio)
        return self.features(
            window,
            sampling_rate=SAMPLE_RATE,
            return_tensors="np",
            padding="max_length",
            max_length=WINDOW_SAMPLES,
            truncation=True,
            do_normalize=True,
        ).input_features.astype(np.float32)

    def predict(self, audio: np.ndarray) -> tuple[float, bool]:
        output = self.session.run(
            None, {"input_features": self.features_for(audio)}
        )[0]
        probability = float(np.asarray(output).reshape(-1)[0])
        return probability, probability >= self.threshold


class Handler(BaseHTTPRequestHandler):
    detector: Detector
    server_version = "smart-turn-sidecar/1"

    def log_message(self, fmt: str, *args) -> None:  # quiet by default; stderr is the log
        print(f"smart-turn: {fmt % args}", flush=True)

    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 (http.server naming)
        if self.path == "/healthz":
            self._json(200, {"ok": True, "model": MODEL_ID})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/turn-complete":
            self._json(404, {"error": "not found"})
            return
        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip()
        if content_type not in ("", "application/octet-stream"):
            self._json(415, {"error": "Content-Type must be application/octet-stream"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length <= 0:
            self._json(400, {"error": "Content-Length required"})
            return
        if length > MAX_BODY_BYTES:
            self._json(413, {"error": f"body over {MAX_BODY_BYTES} bytes"})
            return
        body = self.rfile.read(length)
        try:
            audio = pcm_to_float(body)
        except ValueError as err:
            self._json(400, {"error": str(err)})
            return
        started = time.perf_counter()
        probability, complete = self.detector.predict(audio)
        latency_ms = (time.perf_counter() - started) * 1000.0
        self._json(
            200,
            {
                "complete": complete,
                "probability": probability,
                "latency_ms": round(latency_ms, 3),
                "model": MODEL_ID,
            },
        )


def main() -> None:
    parser = argparse.ArgumentParser(description="smart-turn v3 sidecar")
    parser.add_argument(
        "--model", default=os.environ.get("SMART_TURN_MODEL", DEFAULT_MODEL)
    )
    parser.add_argument(
        "--threshold",
        type=float,
        default=float(os.environ.get("SMART_TURN_THRESHOLD", DEFAULT_THRESHOLD)),
    )
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("SMART_TURN_PORT", DEFAULT_PORT))
    )
    parser.add_argument("--host", default=os.environ.get("SMART_TURN_HOST", "127.0.0.1"))
    args = parser.parse_args()
    if not 0.0 <= args.threshold <= 1.0:
        parser.error("--threshold must be in 0..=1")
    Handler.detector = Detector(args.model, args.threshold)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(
        f"smart-turn: listening on {args.host}:{args.port} "
        f"(model {MODEL_ID}, threshold {args.threshold})",
        flush=True,
    )
    server.serve_forever()


if __name__ == "__main__":
    main()
