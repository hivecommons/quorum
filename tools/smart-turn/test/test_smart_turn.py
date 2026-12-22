"""Unit tests for the smart-turn sidecar. Run: python -m unittest discover -s test"""

import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from server import (  # noqa: E402
    BYTES_PER_SAMPLE,
    Detector,
    SAMPLE_RATE,
    WINDOW_SAMPLES,
    pad_left,
    pcm_to_float,
)


class PadLeftTest(unittest.TestCase):
    def test_short_audio_is_padded_on_the_left(self):
        audio = np.array([1.0, 2.0], dtype=np.float32)
        window = pad_left(audio, 5)
        self.assertEqual(window.tolist(), [0.0, 0.0, 0.0, 1.0, 2.0])

    def test_long_audio_keeps_the_end(self):
        audio = np.arange(10, dtype=np.float32)
        window = pad_left(audio, 4)
        self.assertEqual(window.tolist(), [6.0, 7.0, 8.0, 9.0])

    def test_exact_length_is_unchanged(self):
        audio = np.arange(4, dtype=np.float32)
        self.assertEqual(pad_left(audio, 4).tolist(), [0.0, 1.0, 2.0, 3.0])


class PcmTest(unittest.TestCase):
    def test_whole_samples_are_scaled(self):
        body = (16384).to_bytes(BYTES_PER_SAMPLE, "little", signed=True)
        self.assertAlmostEqual(float(pcm_to_float(body)[0]), 0.5, places=4)

    def test_odd_body_is_refused(self):
        with self.assertRaises(ValueError):
            pcm_to_float(b"\x00\x01\x02")

    def test_empty_body_is_refused(self):
        with self.assertRaises(ValueError):
            pcm_to_float(b"")


class ModelTest(unittest.TestCase):
    """The only model-gated tests: they skip unless SMART_TURN_MODEL points at the
    downloaded ONNX model, which CI never fetches. Everything else — the HTTP endpoints,
    the error statuses and the threshold decision — runs without the model and is
    covered in test_server.py.
    """

    def test_feature_shape(self):
        model = os.environ.get("SMART_TURN_MODEL", "")
        if not model or not os.path.isfile(model):
            self.skipTest("set SMART_TURN_MODEL to run the model shape test")
        detector = Detector(model)
        features = detector.features_for(np.zeros(WINDOW_SAMPLES, dtype=np.float32))
        self.assertEqual(features.shape, (1, 80, 800))
        self.assertEqual(features.dtype, np.float32)


if __name__ == "__main__":
    unittest.main()
