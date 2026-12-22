"""Unit tests for the C1 scorecard harness (score.py). Run: python -m unittest discover -s test

None of these need the ONNX model: probe() runs against a stubbed Detector and a scripted
clock, so the cut indices, the threshold table and the latency statistics are checked against
known inputs — the scorecard's numbers are only as good as this arithmetic.
"""

import os
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import score  # noqa: E402

LONG = 10_000  # samples: every mid-fraction cut sits above the 320-sample floor
SHORT = 200  # samples: every cut bottoms out at the floor
PAUSE = score.PAUSE_SAMPLES  # the 100 ms of silence probe() appends to every cut


class StubDetector:
    """Stands in for server.Detector: records every audio array probe() sends and answers
    "complete" only for the probe that carries a whole phrase plus the pause."""

    def __init__(self, complete_lengths):
        self.complete_lengths = complete_lengths
        self.seen = []

    def predict(self, audio):
        self.seen.append(np.array(audio))
        probability = 0.9 if len(audio) in self.complete_lengths else 0.1
        return probability, probability >= 0.5


class FakeTime:
    """Replaces score.time: perf_counter() returns the next scripted reading, so each
    predict() call measures the scripted latency (readings come in before/after pairs)."""

    def __init__(self, readings):
        self.readings = iter(readings)

    def perf_counter(self):
        return next(self.readings)


def scripted_clock(latencies_ms):
    return FakeTime([reading for ms in latencies_ms for reading in (0.0, ms / 1000.0)])


def phrases():
    return [
        np.full(LONG, 0.5, dtype=np.float32),
        np.full(SHORT, 0.25, dtype=np.float32),
    ]


class ProbeTest(unittest.TestCase):
    def test_cuts_and_pause(self):
        """Every scored probe sends max(320, fraction * phrase) samples plus exactly the
        100 ms pause, and the full probe carries the whole phrase then silence."""
        detector = StubDetector({LONG + PAUSE})
        result = score.probe(detector, phrases())
        # 8 scored probes (4 fractions x 2 phrases), then the silence and noise sanity
        # probes (8 seconds each, no pause appended).
        self.assertEqual(
            [len(audio) for audio in detector.seen[:-2]],
            [5600, 1920, 7600, 1920, 9600, 1920, 11600, 1920],
        )
        self.assertEqual(len(detector.seen[-2]), 8 * score.SAMPLE_RATE)
        self.assertTrue(np.all(detector.seen[-2] == 0.0))
        self.assertEqual(len(detector.seen[-1]), 8 * score.SAMPLE_RATE)
        self.assertTrue(np.any(detector.seen[-1] != 0.0))
        # The long phrase's full probe: all speech, then all pause.
        full = detector.seen[6]
        self.assertTrue(np.all(full[:LONG] == 0.5))
        self.assertTrue(np.all(full[LONG:] == 0.0))
        # ... and its 40% cut keeps only the first 4000 speech samples.
        mid = detector.seen[0]
        self.assertTrue(np.all(mid[:4000] == 0.5))
        self.assertTrue(np.all(mid[4000:] == 0.0))
        self.assertEqual(set(result["mid"]), {"0.4", "0.6", "0.8"})

    def test_threshold_table(self):
        """The stub answers 0.1 for mid cuts and 0.9 for the long phrase's full probe, so
        every threshold from 0.5 to 0.9 must read one true end in two phrases and no false
        early ends in six mid probes (>=, not >: 0.9 still counts at threshold 0.9)."""
        detector = StubDetector({LONG + PAUSE})
        result = score.probe(detector, phrases())
        self.assertEqual(result["mid"]["0.4"], [0.1, 0.1])
        self.assertEqual(result["mid"]["0.6"], [0.1, 0.1])
        self.assertEqual(result["mid"]["0.8"], [0.1, 0.1])
        self.assertEqual(result["full"], [0.9, 0.1])
        for threshold in ("0.5", "0.6", "0.7", "0.8", "0.9"):
            self.assertEqual(
                result["thresholds"][threshold],
                {
                    "false_early_end_rate": 0.0,
                    "true_end_rate": 0.5,
                    "false_early_ends": 0,
                    "mid_probes": 6,
                    "true_ends": 1,
                    "phrases": 2,
                },
            )
        self.assertEqual(result["sanity"], {"silence": 0.1, "noise": 0.1})

    def test_latency_statistics(self):
        """Ten predict() calls at 10..100 ms: the median is the mean of the two middle
        readings (55), the p95 is the 9th of 10 sorted values (90, pinning the
        int(n * 0.95) - 1 index) and the max is 100."""
        detector = StubDetector({LONG + PAUSE})
        with mock.patch.object(score, "time", scripted_clock(range(10, 101, 10))):
            result = score.probe(detector, phrases())
        latency = result["latency_ms"]
        self.assertAlmostEqual(latency["median"], 55.0, places=6)
        self.assertAlmostEqual(latency["p95"], 90.0, places=6)
        self.assertAlmostEqual(latency["max"], 100.0, places=6)


class LoadPhrasesTest(unittest.TestCase):
    def test_reads_s16le_phrases_in_sorted_order(self):
        with tempfile.TemporaryDirectory() as fixture:
            for name, body in (
                ("phrase-b.raw", (-32768).to_bytes(2, "little", signed=True)),
                ("phrase-a.raw", (32767).to_bytes(2, "little", signed=True)),
                ("notes.txt", b"not a phrase"),
            ):
                with open(os.path.join(fixture, name), "wb") as handle:
                    handle.write(body)
            loaded = score.load_phrases(fixture)
        self.assertEqual([p.tolist() for p in loaded], [[-1.0], [32767 / 32768]])
        self.assertEqual([str(p.dtype) for p in loaded], ["float32", "float32"])

    def test_empty_fixture_loads_nothing(self):
        with tempfile.TemporaryDirectory() as fixture:
            self.assertEqual(score.load_phrases(fixture), [])


if __name__ == "__main__":
    unittest.main()
