#!/usr/bin/env python3
"""Score smart-turn v3 at quorum's early-pause point on a phrase fixture.

This is the C1 scorecard harness. It simulates the decision quorum makes at
`QUORUM_COMPANION_EARLY_MS` (100 ms of silence after speech): score the turn audio so far and
finalize the segment early if the model says the turn is complete.

The fixture is a directory of `phrase-*.raw` files (mono 16 kHz s16le), one complete utterance
each. For every phrase it probes:

- prefixes at 40, 60 and 80 percent, plus 100 ms of silence: a pause in the middle of the turn.
  A `complete` answer here is a false early end (it cuts the speaker off).
- the whole phrase plus 100 ms of silence: the turn really ended. A `complete` answer here is a
  true end (it saves the rest of the 500 ms silence window).

It also runs silence and noise as sanity checks. Output is a table plus optional JSON.

Usage: python score.py <fixture-dir> [--model PATH] [--json OUT]
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import statistics
import sys
import time

import numpy as np

from server import DEFAULT_MODEL, DEFAULT_THRESHOLD, Detector, SAMPLE_RATE

PAUSE_SAMPLES = int(0.1 * SAMPLE_RATE)
MID_FRACTIONS = (0.4, 0.6, 0.8)
FULL = 1.0


def load_phrases(fixture: str) -> list[np.ndarray]:
    paths = sorted(glob.glob(os.path.join(fixture, "phrase-*.raw")))
    phrases = []
    for path in paths:
        with open(path, "rb") as handle:
            phrases.append(
                np.frombuffer(handle.read(), dtype="<i2").astype(np.float32) / 32768.0
            )
    return phrases


def probe(detector: Detector, phrases: list[np.ndarray]) -> dict:
    pause = np.zeros(PAUSE_SAMPLES, dtype=np.float32)
    rows: dict[float, list[float]] = {}
    latencies: list[float] = []
    for fraction in MID_FRACTIONS + (FULL,):
        values = []
        for phrase in phrases:
            cut = max(320, int(len(phrase) * fraction))
            audio = np.concatenate([phrase[:cut], pause])
            started = time.perf_counter()
            probability, _ = detector.predict(audio)
            latencies.append((time.perf_counter() - started) * 1000.0)
            values.append(probability)
        rows[fraction] = values

    thresholds = {}
    for threshold in (0.5, 0.6, 0.7, 0.8, 0.9):
        false_ends = sum(
            value >= threshold for fraction in MID_FRACTIONS for value in rows[fraction]
        )
        mid_total = len(MID_FRACTIONS) * len(phrases)
        true_ends = sum(value >= threshold for value in rows[FULL])
        thresholds[str(threshold)] = {
            "false_early_end_rate": false_ends / mid_total if mid_total else 0.0,
            "true_end_rate": true_ends / len(phrases) if phrases else 0.0,
            "false_early_ends": false_ends,
            "mid_probes": mid_total,
            "true_ends": true_ends,
            "phrases": len(phrases),
        }

    sanity = {
        "silence": detector.predict(np.zeros(8 * SAMPLE_RATE, dtype=np.float32))[0],
        "noise": detector.predict(
            np.random.default_rng(0)
            .normal(0.0, 0.1, 8 * SAMPLE_RATE)
            .astype(np.float32)
        )[0],
    }
    return {
        "mid": {str(f): rows[f] for f in MID_FRACTIONS},
        "full": rows[FULL],
        "thresholds": thresholds,
        "sanity": sanity,
        "latency_ms": {
            "median": statistics.median(latencies),
            "p95": sorted(latencies)[max(0, int(len(latencies) * 0.95) - 1)],
            "max": max(latencies),
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="smart-turn C1 scorecard")
    parser.add_argument("fixture")
    parser.add_argument("--model", default=os.environ.get("SMART_TURN_MODEL", DEFAULT_MODEL))
    parser.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    parser.add_argument("--json", default=None)
    args = parser.parse_args()

    phrases = load_phrases(args.fixture)
    if not phrases:
        print(f"no phrase-*.raw in {args.fixture}", file=sys.stderr)
        return 2
    detector = Detector(args.model, args.threshold)
    result = probe(detector, phrases)

    print(f"fixture: {len(phrases)} phrases")
    print("probability of 'turn complete' at the early-pause point (+100 ms silence)")
    print(f"{'cut':>5}  " + "  ".join(f"p{i}" for i in range(len(phrases))) + "   mean")
    for fraction in MID_FRACTIONS + (FULL,):
        values = result["mid"].get(str(fraction), result["full"])
        mean = float(np.mean(values))
        print(
            f"{int(fraction * 100):4d}%  "
            + "  ".join(f"{v:.3f}" for v in values)
            + f"   {mean:.3f}"
        )
    print()
    print(f"{'th':>5}  {'false early':>11}  {'true end':>8}")
    for threshold, row in result["thresholds"].items():
        print(
            f"{threshold:>5}  "
            f"{row['false_early_ends']:>3}/{row['mid_probes']:<3} "
            f"{row['false_early_end_rate'] * 100:>4.0f}%  "
            f"{row['true_ends']:>2}/{row['phrases']:<2} "
            f"{row['true_end_rate'] * 100:>4.0f}%"
        )
    print()
    print(
        "sanity: silence {silence:.3f}, noise {noise:.3f}".format(**result["sanity"])
    )
    print(
        "inference: median {median:.1f} ms, p95 {p95:.1f} ms".format(
            **result["latency_ms"]
        )
    )
    if args.json:
        with open(args.json, "w", encoding="utf-8") as handle:
            json.dump(result, handle, indent=2)
        print(f"wrote {args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
