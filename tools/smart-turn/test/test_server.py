"""HTTP endpoint and turn-decision tests for the smart-turn sidecar.

None of these need the ONNX model: the Handler is served with a Detector whose
InferenceSession is a fake returning a fixed probability, so the request parsing, the
error responses and the threshold decision all run through the real code. The only
model-gated assertions are ModelTest in test_smart_turn.py, which skips whenever
SMART_TURN_MODEL is unset (as in CI); the feature shape it checks is pinned here too,
via the stubbed session, so a regression cannot hide behind that skip.
"""

import http.client
import json
import os
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from server import (  # noqa: E402
    MAX_BODY_BYTES,
    MODEL_ID,
    SAMPLE_RATE,
    Detector,
    Handler,
)
from transformers import WhisperFeatureExtractor  # noqa: E402


class FakeSession:
    """Stands in for ort.InferenceSession: records the features, returns a fixed score."""

    def __init__(self, probability: float) -> None:
        self.probability = probability
        self.last_features = None

    def run(self, output_names, feeds):
        self.last_features = feeds["input_features"]
        return [np.array([self.probability], dtype=np.float32)]


class StubbedDetector(Detector):
    """A Detector with the ONNX session replaced by a fake returning a fixed probability.

    Everything else — the Whisper feature pipeline and the threshold decision — is the
    real code, so predict() and the HTTP surface run without the model file.
    """

    def __init__(self, probability: float, threshold: float = 0.5) -> None:
        self.session = FakeSession(probability)
        self.features = WhisperFeatureExtractor(chunk_length=8)
        self.threshold = threshold


class PredictTest(unittest.TestCase):
    """Detector.predict's decision is `probability >= threshold`, nothing else.

    The probability comes back from the session as float32 and the threshold is a
    float64, so the boundary cases use values exactly representable in both (0.5,
    0.75); a value like 0.9 sits below its float64 name once narrowed.
    """

    AUDIO = np.arange(SAMPLE_RATE, dtype="<i2").astype(np.float32) / 32768.0

    def test_probability_at_the_threshold_completes_the_turn(self):
        detector = StubbedDetector(probability=0.5, threshold=0.5)
        probability, complete = detector.predict(self.AUDIO)
        self.assertEqual(probability, 0.5)
        self.assertTrue(complete)  # the rule is >=: exactly at the threshold counts

    def test_probability_just_below_the_threshold_does_not_complete(self):
        detector = StubbedDetector(probability=0.5 - 1e-6, threshold=0.5)
        _, complete = detector.predict(self.AUDIO)
        self.assertFalse(complete)

    def test_a_raised_threshold_moves_the_boundary(self):
        self.assertTrue(StubbedDetector(0.75, threshold=0.75).predict(self.AUDIO)[1])
        self.assertFalse(StubbedDetector(0.74, threshold=0.75).predict(self.AUDIO)[1])

    def test_features_reach_the_session_in_the_documented_shape(self):
        # The same contract ModelTest pins with the model, checked here without it.
        detector = StubbedDetector(probability=0.5)
        detector.predict(self.AUDIO)
        features = detector.session.last_features
        self.assertEqual(features.shape, (1, 80, 800))
        self.assertEqual(features.dtype, np.float32)


class HandlerTest(unittest.TestCase):
    """The HTTP surface: /healthz, /turn-complete and the error statuses."""

    @classmethod
    def setUpClass(cls):
        cls.detector = StubbedDetector(probability=0.5)
        Handler.detector = cls.detector
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def request(self, method, path, body=b"", headers=None):
        """One request through a fresh connection; returns (status, parsed JSON body)."""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            payload = response.read()
        finally:
            conn.close()
        return response.status, json.loads(payload) if payload else None

    @staticmethod
    def pcm(samples):
        return np.arange(samples, dtype="<i2").tobytes()

    def test_healthz_reports_ok_with_the_model_name(self):
        status, payload = self.request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"ok": True, "model": MODEL_ID})

    def test_unknown_get_path_is_a_404(self):
        status, payload = self.request("GET", "/nope")
        self.assertEqual(status, 404)
        self.assertIn("error", payload)

    def test_turn_complete_returns_the_decision_for_valid_pcm(self):
        self.detector.session.probability = 0.9
        status, payload = self.request(
            "POST",
            "/turn-complete",
            body=self.pcm(SAMPLE_RATE),  # 1 s of audio
            headers={"Content-Type": "application/octet-stream"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            set(payload), {"complete", "probability", "latency_ms", "model"}
        )
        self.assertTrue(payload["complete"])
        self.assertAlmostEqual(payload["probability"], 0.9)
        self.assertEqual(payload["model"], MODEL_ID)
        self.assertGreaterEqual(payload["latency_ms"], 0.0)

    def test_turn_complete_below_the_threshold_reports_incomplete(self):
        # No Content-Type at all is accepted too, like application/octet-stream.
        self.detector.session.probability = 0.1
        status, payload = self.request("POST", "/turn-complete", body=self.pcm(8000))
        self.assertEqual(status, 200)
        self.assertFalse(payload["complete"])
        self.assertAlmostEqual(payload["probability"], 0.1)

    def test_turn_complete_refuses_a_wrong_content_type(self):
        # Empty body: the server answers from the headers alone, so the client must not
        # leave bytes unread in the socket (an unread body turns the server's close into
        # a TCP reset that can race the response).
        status, payload = self.request(
            "POST",
            "/turn-complete",
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 415)
        self.assertIn("application/octet-stream", payload["error"])

    def test_turn_complete_requires_a_positive_content_length(self):
        status, payload = self.request(
            "POST", "/turn-complete", headers={"Content-Length": "0"}
        )
        self.assertEqual(status, 400)
        self.assertIn("Content-Length", payload["error"])

    def test_turn_complete_refuses_a_non_numeric_content_length(self):
        status, payload = self.request(
            "POST",
            "/turn-complete",
            headers={"Content-Length": "many"},
        )
        self.assertEqual(status, 400)
        self.assertIn("Content-Length", payload["error"])

    def test_turn_complete_refuses_an_oversized_body_without_reading_it(self):
        status, payload = self.request(
            "POST",
            "/turn-complete",
            headers={"Content-Length": str(MAX_BODY_BYTES + 1)},
        )
        self.assertEqual(status, 413)
        self.assertIn(str(MAX_BODY_BYTES), payload["error"])

    def test_turn_complete_refuses_odd_length_pcm(self):
        status, payload = self.request(
            "POST", "/turn-complete", body=b"\x00\x01\x02"
        )
        self.assertEqual(status, 400)
        self.assertIn("odd byte count", payload["error"])

    def test_unknown_post_path_is_a_404(self):
        status, payload = self.request("POST", "/other")
        self.assertEqual(status, 404)
        self.assertIn("error", payload)


if __name__ == "__main__":
    unittest.main()
