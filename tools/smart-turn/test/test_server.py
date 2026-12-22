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
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from server import (  # noqa: E402
    MAX_BODY_BYTES,
    MODEL_ID,
    SAMPLE_RATE,
    Detector,
    Handler,
    main,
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


def request(port, method, path, body=b"", headers=None):
    """One request through a fresh connection; returns (status, parsed JSON body)."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        payload = response.read()
    finally:
        conn.close()
    return response.status, json.loads(payload) if payload else None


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
        return request(self.port, method, path, body=body, headers=headers)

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


class AuthTest(unittest.TestCase):
    """The X-API-Key gate (#245): with a token set, both routes refuse anything else."""

    TOKEN = "test-token"

    @classmethod
    def setUpClass(cls):
        cls.detector = StubbedDetector(probability=0.9)
        Handler.detector = cls.detector
        Handler.token = cls.TOKEN
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        Handler.token = None  # the other classes exercise the tokenless handler

    def request(self, method, path, body=b"", headers=None):
        return request(self.port, method, path, body=body, headers=headers)

    @staticmethod
    def pcm(samples):
        return np.arange(samples, dtype="<i2").tobytes()

    def test_healthz_refuses_a_missing_key(self):
        status, payload = self.request("GET", "/healthz")
        self.assertEqual(status, 401)
        self.assertIn("error", payload)

    def test_healthz_refuses_a_wrong_key(self):
        status, _ = self.request("GET", "/healthz", headers={"X-API-Key": "wrong"})
        self.assertEqual(status, 401)

    def test_healthz_accepts_the_right_key(self):
        status, payload = self.request(
            "GET", "/healthz", headers={"X-API-Key": self.TOKEN}
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"ok": True, "model": MODEL_ID})

    def test_turn_complete_refuses_a_missing_key_without_running_inference(self):
        self.detector.session.last_features = None
        status, payload = self.request(
            "POST",
            "/turn-complete",
            body=self.pcm(SAMPLE_RATE),
            headers={"Content-Type": "application/octet-stream"},
        )
        self.assertEqual(status, 401)
        self.assertIn("error", payload)
        # The refusal must happen before any ONNX work: a 401 costs no CPU.
        self.assertIsNone(self.detector.session.last_features)

    def test_turn_complete_refuses_a_wrong_key(self):
        status, _ = self.request(
            "POST",
            "/turn-complete",
            body=self.pcm(SAMPLE_RATE),
            headers={"Content-Type": "application/octet-stream", "X-API-Key": "wrong"},
        )
        self.assertEqual(status, 401)

    def test_turn_complete_accepts_the_right_key(self):
        status, payload = self.request(
            "POST",
            "/turn-complete",
            body=self.pcm(SAMPLE_RATE),
            headers={"Content-Type": "application/octet-stream", "X-API-Key": self.TOKEN},
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["complete"])

    def test_auth_precedes_routing_so_unknown_paths_stay_hidden(self):
        # A caller without the key learns nothing about the route table, not even 404s.
        status, _ = self.request("GET", "/nope")
        self.assertEqual(status, 401)
        status, _ = self.request("POST", "/other", body=self.pcm(8000))
        self.assertEqual(status, 401)


class StartAuthTest(unittest.TestCase):
    """main() refuses to start without a token unless that is explicitly allowed (#245)."""

    NO_MODEL = "/nonexistent/smart-turn-v3.2-cpu.onnx"

    def run_main(self, argv, env_overrides=None):
        """Run main() with the SMART_TURN_* environment cleared and a fake argv.

        The model path never exists, so a run that passes the auth gate fails at the
        Detector's model load — FileNotFoundError is the proof the gate opened.
        """
        env = {k: v for k, v in os.environ.items() if not k.startswith("SMART_TURN_")}
        env.update(env_overrides or {})
        token_before = Handler.token
        try:
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(sys, "argv", ["server.py", *argv]),
            ):
                main()
        finally:
            Handler.token = token_before

    def test_main_refuses_to_start_without_a_token(self):
        with self.assertRaises(SystemExit) as ctx:
            self.run_main(["--model", self.NO_MODEL])
        self.assertEqual(ctx.exception.code, 2)

    def test_main_starts_with_a_token(self):
        with self.assertRaises(FileNotFoundError):
            self.run_main(["--model", self.NO_MODEL, "--token", "secret"])

    def test_the_token_can_come_from_the_environment(self):
        with self.assertRaises(FileNotFoundError):
            self.run_main(["--model", self.NO_MODEL], {"SMART_TURN_TOKEN": "secret"})

    def test_insecure_opts_into_an_unauthenticated_start(self):
        with self.assertRaises(FileNotFoundError):
            self.run_main(["--model", self.NO_MODEL, "--insecure"])

    def test_the_insecure_opt_in_can_come_from_the_environment(self):
        with self.assertRaises(FileNotFoundError):
            self.run_main(
                ["--model", self.NO_MODEL], {"SMART_TURN_ALLOW_UNAUTHENTICATED": "1"}
            )


if __name__ == "__main__":
    unittest.main()
