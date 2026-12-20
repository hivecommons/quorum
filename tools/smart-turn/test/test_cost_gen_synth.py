"""Unit tests for the synthetic cost fixture generator. Run: python -m unittest discover -s test"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from cost.gen_synth import (  # noqa: E402
    BYTES_PER_SAMPLE,
    MAX_SECONDS,
    MIN_SECONDS,
    SAMPLE_RATE,
    write_fixture,
)

DEFAULT_PHRASES = 8
DEFAULT_SEED = 21411


class GenSynthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def test_same_seed_writes_identical_bytes(self):
        first = write_fixture(self.tmp.name, DEFAULT_PHRASES, DEFAULT_SEED)
        with tempfile.TemporaryDirectory() as other:
            second = write_fixture(other, DEFAULT_PHRASES, DEFAULT_SEED)
            self.assertEqual(len(first), len(second))
            for path_a, path_b in zip(first, second):
                with open(path_a, "rb") as handle_a, open(path_b, "rb") as handle_b:
                    self.assertEqual(handle_a.read(), handle_b.read())

    def test_fixture_is_s16le_phrases_in_range(self):
        paths = write_fixture(self.tmp.name, DEFAULT_PHRASES, DEFAULT_SEED)
        self.assertEqual(len(paths), DEFAULT_PHRASES)
        for path in paths:
            with open(path, "rb") as handle:
                body = handle.read()
            self.assertEqual(len(body) % BYTES_PER_SAMPLE, 0)
            # The generator writes 1.5-9 s of audio plus the 100 ms trailing pause.
            self.assertGreaterEqual(
                len(body), (MIN_SECONDS * SAMPLE_RATE + 0.1 * SAMPLE_RATE) * BYTES_PER_SAMPLE
            )
            self.assertLessEqual(
                len(body), (MAX_SECONDS * SAMPLE_RATE + 0.1 * SAMPLE_RATE) * BYTES_PER_SAMPLE + BYTES_PER_SAMPLE
            )

    def test_phrases_differ(self):
        paths = write_fixture(self.tmp.name, DEFAULT_PHRASES, DEFAULT_SEED)
        bodies = set()
        for path in paths:
            with open(path, "rb") as handle:
                bodies.add(handle.read())
        self.assertEqual(len(bodies), DEFAULT_PHRASES)

    def test_phrases_are_not_silence(self):
        for path in write_fixture(self.tmp.name, DEFAULT_PHRASES, DEFAULT_SEED):
            with open(path, "rb") as handle:
                body = handle.read()
            samples = [
                int.from_bytes(body[i : i + 2], "little", signed=True)
                for i in range(0, len(body), 2)
            ]
            self.assertGreater(max(abs(sample) for sample in samples), 3000)


if __name__ == "__main__":
    unittest.main()
