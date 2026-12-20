#!/usr/bin/env python3
"""Deterministic synthetic utterances for the Q2 placement cost benches (spike C,
hivecommons/hive#21411).

The cost benches measure latency, memory and CPU, which depend on the shape of the work (an
8 s mono 16 kHz window through the Whisper front end and the int8 model), not on the audio
being real speech. This generator therefore emits reproducible speech-like phrases - voiced
segments with a drifting fundamental and harmonics over a low noise floor, separated by
pauses - so every placement and every CI run scores byte-identical inputs.

This is a COST fixture, not a quality fixture: it says nothing about false early ends or true
ends. For that, follow [fixture/README.md](../fixture/README.md) and score the consented
real-speech fixture with [score.py](../score.py).

Usage: python gen_synth.py --out DIR [--phrases 8] [--seed 21411]
"""

from __future__ import annotations

import argparse
import array
import math
import os
import random
import sys

SAMPLE_RATE = 16_000
BYTES_PER_SAMPLE = 2
# The pause quorum waits before deciding, appended to each phrase, as score.py probes.
PAUSE_SECONDS = 0.1
MIN_SECONDS = 1.5
MAX_SECONDS = 9.0
LEADING_SILENCE_SECONDS = (0.05, 0.20)
VOICED_SECONDS = (0.12, 0.45)
F0_HZ = (95.0, 230.0)
F0_DRIFT_HZ = (-15.0, 15.0)
HARMONICS = 5
# 1/k^2 harmonic weights, summed: normalizes the waveform so `amplitude` is the peak.
HARMONIC_WEIGHT_SUM = sum(1.0 / (k * k) for k in range(1, HARMONICS + 1))
NOISE_AMPLITUDE = 0.02
# The harmonics rarely align, so the summed waveform peaks well below this; it is the segment
# envelope's ceiling, not the output peak.
PEAK_AMPLITUDE = 0.7
RAMP_SECONDS = 0.01
DEFAULT_PHRASES = 8
DEFAULT_SEED = 21411
# Keeps each phrase's RNG independent of the phrase count, so --phrases 4 is a prefix of
# --phrases 8 rather than a different fixture.
SEED_STRIDE = 100_003


def synth_phrase(rng: random.Random) -> list[float]:
    """One utterance as float samples in -1..1: voiced segments separated by pauses."""
    total = int(rng.uniform(MIN_SECONDS, MAX_SECONDS) * SAMPLE_RATE)
    samples = [0.0] * total
    position = int(rng.uniform(*LEADING_SILENCE_SECONDS) * SAMPLE_RATE)
    ramp = max(1, int(RAMP_SECONDS * SAMPLE_RATE))
    while position < total - ramp:
        length = min(
            int(rng.uniform(*VOICED_SECONDS) * SAMPLE_RATE), total - position
        )
        if length < 2 * ramp:
            break
        fundamental = rng.uniform(*F0_HZ)
        drift = rng.uniform(*F0_DRIFT_HZ)
        amplitude = PEAK_AMPLITUDE * rng.uniform(0.7, 1.0)
        for index in range(length):
            frequency = fundamental + drift * (index / length)
            phase = 2.0 * math.pi * frequency * (position + index) / SAMPLE_RATE
            value = sum(math.sin(phase * k) / (k * k) for k in range(1, HARMONICS + 1)) / HARMONIC_WEIGHT_SUM
            envelope = 1.0
            if index < ramp:
                envelope = 0.5 - 0.5 * math.cos(math.pi * index / ramp)
            elif index > length - ramp:
                envelope = 0.5 - 0.5 * math.cos(math.pi * (length - index) / ramp)
            noise = (rng.random() - 0.5) * 2.0 * NOISE_AMPLITUDE
            samples[position + index] = (
                amplitude * envelope * value / HARMONICS + noise
            )
        position += length + int(rng.uniform(*VOICED_SECONDS) * SAMPLE_RATE)
    return samples


def write_fixture(out: str, phrases: int, seed: int) -> list[str]:
    """Writes `phrase-NN.raw` files (mono 16 kHz s16le) into `out`; returns the paths."""
    os.makedirs(out, exist_ok=True)
    pause = b"\x00" * (int(PAUSE_SECONDS * SAMPLE_RATE) * BYTES_PER_SAMPLE)
    written = []
    for index in range(phrases):
        rng = random.Random(seed * SEED_STRIDE + index)
        samples = synth_phrase(rng)
        pcm = array.array(
            "h",
            (
                max(-32768, min(32767, int(sample * 32767.0)))
                for sample in samples
            ),
        )
        if sys.byteorder == "big":  # keep the fixture s16le on every platform
            pcm.byteswap()
        path = os.path.join(out, f"phrase-{index + 1:02d}.raw")
        with open(path, "wb") as handle:
            pcm.tofile(handle)
            handle.write(pause)
        written.append(path)
    return written


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, help="directory to write phrase-*.raw into")
    parser.add_argument("--phrases", type=int, default=DEFAULT_PHRASES)
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    args = parser.parse_args()
    for path in write_fixture(args.out, args.phrases, args.seed):
        print(path)


if __name__ == "__main__":
    main()
