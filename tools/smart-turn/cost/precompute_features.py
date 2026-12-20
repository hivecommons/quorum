#!/usr/bin/env python3
"""Precomputes the Whisper log-mel features for the synthetic cost fixture, for
[bench_node.mjs](bench_node.mjs) (spike C, hivecommons/hive#21411).

`onnxruntime-node` runs the same int8 model, but the Whisper front end has no JavaScript
port in this spike, so the features are produced here by the sidecar's own extractor
(`server.Detector`). The Node bench then measures that placement's inference path on inputs
identical to the other benches; see [README.md](README.md) for what that means when reading
its numbers.

Usage: python precompute_features.py --model PATH --fixture DIR --out DIR
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS_DIR = os.path.normpath(os.path.join(HERE, ".."))
BYTES_PER_SAMPLE = 2
SAMPLE_RATE = 16_000
PAUSE_BYTES = int(0.1 * SAMPLE_RATE) * BYTES_PER_SAMPLE
FEATURE_DECIMALS = 6


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model", required=True)
    parser.add_argument("--fixture", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    sys.path.insert(0, TOOLS_DIR)
    from server import Detector, pcm_to_float  # noqa: E402 (path is set up above)

    detector = Detector(args.model)
    os.makedirs(args.out, exist_ok=True)
    paths = sorted(glob.glob(os.path.join(args.fixture, "phrase-*.raw")))
    if not paths:
        sys.exit(f"no phrase-*.raw in {args.fixture}")
    for path in paths:
        with open(path, "rb") as handle:
            body = handle.read() + b"\x00" * PAUSE_BYTES
        features = detector.features_for(pcm_to_float(body))
        mels, frames = features.shape[1], features.shape[2]
        record = {
            "name": os.path.basename(path),
            "mels": int(mels),
            "frames": int(frames),
            "features": [
                round(float(value), FEATURE_DECIMALS) for value in features.reshape(-1)
            ],
        }
        out_path = os.path.join(
            args.out, os.path.basename(path).replace(".raw", ".features.json")
        )
        with open(out_path, "w", encoding="utf-8") as handle:
            json.dump(record, handle)
        print(out_path)


if __name__ == "__main__":
    main()
