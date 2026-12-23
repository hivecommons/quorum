"""Unit tests for the smart-turn C1 scorecard harness (score.py).

Run: python -m unittest discover -s test

The Detector is stubbed: probe() is scored against a fixed probability per input length, so
the tests control exactly which probes cross which threshold, and every scored audio is
recorded so the cut indices, the pause suffix and the sanity inputs can be checked. No model
is needed.
"""

import os
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from score import (  # noqa: E402
    FULL,
    MID_FRACTIONS,
    PAUSE_SAMPLES,
    SAMPLE_RATE,
    load_phrases,
    probe,
)


class StubDetector:
    """Returns a fixed probability per input length and records every audio it scored."""

    def __init__(self, probability_by_length, default=0.0):
        self.probability_by_length = probability_by_length
        self.default = default
        self.seen = []

    def predict(self, audio):
        audio = np.asarray(audio)
        self.seen.append(audio)
        probability = self.probability_by_length.get(int(audio.shape[0]), self.default)
        return probability, probability >= 0.5


# Four constant-valued phrases: the content check can then verify that each probe carries an
# intact prefix of its phrase. Lengths are chosen so every (phrase, fraction) cut is distinct:
# 1000 -> 400/600/800/1000, 1100 -> 440/660/880/1100, 1300 -> 520/780/1040/1300, and the short
# 502-sample phrase exercises the 320-sample cut floor (200 and 301 both floor to 320).
PHRASE_VALUES = {1000: 0.1, 1100: -0.2, 1300: 0.3, 502: 0.25}
PHRASES = [
    np.full(length, value, dtype=np.float32)
    for length, value in PHRASE_VALUES.items()
]

# (phrase length, cut) in the order probe() scores them: fraction outer, phrase inner.
EXPECTED_PROBES = [
    (1000, 400),
    (1100, 440),
    (1300, 520),
    (502, 320),
    (1000, 600),
    (1100, 660),
    (1300, 780),
    (502, 320),
    (1000, 800),
    (1100, 880),
    (1300, 1040),
    (502, 401),
    (1000, 1000),
    (1100, 1100),
    (1300, 1300),
    (502, 502),
]

# Probability per probe audio length (cut + pause): mid-cut probabilities are spread across
# the threshold table's range, full-phrase ones pick which phrases read as ended. The 0.5
# values sit exactly on the 0.5 threshold row to pin the >= comparison.
MID_PROBABILITY = {
    400: 0.45,
    440: 0.55,
    520: 0.65,
    600: 0.75,
    660: 0.85,
    780: 0.95,
    800: 0.0,
    880: 0.5,
    1040: 0.58,
    320: 0.92,
    401: 0.0,
}
FULL_PROBABILITY = {1000: 0.62, 1100: 0.91, 1300: 0.48, 502: 0.5}
SANITY_LENGTH = 8 * SAMPLE_RATE
SANITY_PROBABILITY = 0.07


def stub_detector():
    by_length = {
        cut + PAUSE_SAMPLES: probability
        for cut, probability in MID_PROBABILITY.items()
    }
    by_length.update(
        {cut + PAUSE_SAMPLES: probability for cut, probability in FULL_PROBABILITY.items()}
    )
    by_length[SANITY_LENGTH] = SANITY_PROBABILITY
    return StubDetector(by_length)


class ProbeTest(unittest.TestCase):
    def setUp(self):
        self.detector = stub_detector()
        self.result = probe(self.detector, PHRASES)

    def test_every_probe_cuts_at_the_expected_index_and_appends_silence(self):
        self.assertEqual(len(self.detector.seen), len(EXPECTED_PROBES) + 2)
        for audio, (length, cut) in zip(self.detector.seen, EXPECTED_PROBES):
            self.assertEqual(audio.shape[0], cut + PAUSE_SAMPLES)
            self.assertTrue(
                np.all(audio[:cut] == PHRASE_VALUES[length]),
                f"prefix of the {length}-sample phrase damaged at cut {cut}",
            )
            self.assertTrue(np.all(audio[cut:] == 0.0), f"no pause appended at cut {cut}")

    def test_threshold_table_separates_mid_cuts_from_full_phrases(self):
        # Mid values: 0.45 0.75 0.0 0.55 0.85 0.5 0.65 0.95 0.58 0.92 0.92 0.0 (12 probes).
        # Full values: 0.62 0.91 0.48 0.5 (4 phrases). Counts per threshold, by hand:
        expected = {
            "0.5": (9, 3),
            "0.6": (6, 2),
            "0.7": (5, 1),
            "0.8": (4, 1),
            "0.9": (3, 1),
        }
        self.assertEqual(
            sorted(self.result["thresholds"]), ["0.5", "0.6", "0.7", "0.8", "0.9"]
        )
        for threshold, (false_ends, true_ends) in expected.items():
            row = self.result["thresholds"][threshold]
            self.assertEqual(row["false_early_ends"], false_ends, threshold)
            self.assertEqual(row["mid_probes"], 12)
            self.assertEqual(row["false_early_end_rate"], false_ends / 12)
            self.assertEqual(row["true_ends"], true_ends, threshold)
            self.assertEqual(row["phrases"], 4)
            self.assertEqual(row["true_end_rate"], true_ends / 4)

    def test_mid_and_full_probabilities_are_reported_per_fraction(self):
        self.assertEqual(sorted(self.result["mid"]), sorted(str(f) for f in MID_FRACTIONS))
        for fraction in MID_FRACTIONS:
            self.assertEqual(len(self.result["mid"][str(fraction)]), len(PHRASES))
        self.assertEqual(self.result["full"], [FULL_PROBABILITY[len(p)] for p in PHRASES])
        self.assertEqual(FULL, 1.0)

    def test_sanity_probes_score_silence_and_noise(self):
        silence, noise = self.detector.seen[-2:]
        self.assertEqual(silence.shape, (SANITY_LENGTH,))
        self.assertTrue(np.all(silence == 0.0))
        self.assertEqual(noise.shape, (SANITY_LENGTH,))
        self.assertFalse(np.all(noise == 0.0))
        self.assertEqual(
            self.result["sanity"], {"silence": SANITY_PROBABILITY, "noise": SANITY_PROBABILITY}
        )

    def test_latency_stats_cover_every_predict_call(self):
        # 16 probes (4 fractions x 4 phrases) + 2 sanity checks.
        self.assertEqual(len(self.detector.seen), 18)
        stats = self.result["latency_ms"]
        self.assertEqual(sorted(stats), ["max", "median", "p95"])
        self.assertGreaterEqual(stats["median"], 0.0)
        self.assertLessEqual(stats["median"], stats["p95"])
        self.assertLessEqual(stats["p95"], stats["max"])


class LoadPhrasesTest(unittest.TestCase):
    def test_loads_phrase_files_sorted_and_scaled_to_float(self):
        with tempfile.TemporaryDirectory() as fixture:
            # Out of order on disk: load_phrases must sort, so scores pair with phrases
            # deterministically. Non-matching files are ignored.
            with open(os.path.join(fixture, "phrase-02.raw"), "wb") as handle:
                handle.write(np.array([16384, -16384], dtype="<i2").tobytes())
            with open(os.path.join(fixture, "phrase-01.raw"), "wb") as handle:
                handle.write(np.array([3276], dtype="<i2").tobytes())
            with open(os.path.join(fixture, "notes.txt"), "w", encoding="utf-8") as handle:
                handle.write("not a phrase")
            phrases = load_phrases(fixture)
        self.assertEqual(len(phrases), 2)
        self.assertEqual(phrases[0].dtype, np.float32)
        np.testing.assert_allclose(phrases[0], [3276 / 32768], rtol=1e-6)
        np.testing.assert_allclose(phrases[1], [0.5, -0.5], rtol=1e-6)

    def test_empty_fixture_returns_no_phrases(self):
        with tempfile.TemporaryDirectory() as fixture:
            self.assertEqual(load_phrases(fixture), [])


if __name__ == "__main__":
    unittest.main()
