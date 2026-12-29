"""Unit tests for the real-audio fixture converter (fixture/prepare.sh).

Run: python -m unittest discover -s test

Each test builds a small recording directory with a generated sine tone, breaks one thing in it,
and runs the script. ffmpeg, ffprobe and jq must be installed: without them the tests are skipped
on a workstation, but run (and fail) in CI, so the consent check cannot go untested there.
"""

import json
import math
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
import wave

TOOL = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PREPARE = os.path.join(TOOL, "fixture", "prepare.sh")
CASE = "case-1-quiet.wav"
MISSING = [tool for tool in ("ffmpeg", "ffprobe", "jq") if shutil.which(tool) is None]


def write_tone(path, seconds=2.0, rate=48000, sample_width=2):
    """Writes a stereo tone (100 samples per period) as PCM WAV with the given bytes per sample."""
    peak = 2 ** (8 * sample_width - 2)
    period = b"".join(
        struct.pack("<i", int(peak * math.sin(2 * math.pi * i / 100)))[:sample_width] * 2
        for i in range(100)
    )
    with wave.open(path, "wb") as out:
        out.setnchannels(2)
        out.setsampwidth(sample_width)
        out.setframerate(rate)
        out.writeframes(period * int(seconds * rate / 100))


@unittest.skipIf(MISSING and not os.environ.get("CI"), f"not installed: {', '.join(MISSING)}")
class PrepareTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.recording = os.path.join(work.name, "recording")
        self.fixture = os.path.join(work.name, "fixture")
        os.mkdir(self.recording)
        self.write("CONSENT.md", "A consents.\n")
        self.write("manifest.json", json.dumps({"cases": [{"file": CASE}]}))
        self.write_transcript((0.0, 0.5), (0.5, 1.5))
        write_tone(os.path.join(self.recording, CASE))

    def write(self, name, text):
        with open(os.path.join(self.recording, name), "w", encoding="utf-8") as out:
            out.write(text)

    def write_transcript(self, *spans):
        lines = [
            json.dumps({"utterance": f"u{i:03d}", "case_file": CASE, "start": start, "end": end})
            for i, (start, end) in enumerate(spans, 1)
        ]
        self.write("transcript.jsonl", "\n".join(lines) + "\n")

    def remove(self, name):
        os.remove(os.path.join(self.recording, name))

    def prepare(self):
        return subprocess.run(
            ["bash", PREPARE, self.recording, self.fixture],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def phrases(self):
        return sorted(os.listdir(self.fixture)) if os.path.isdir(self.fixture) else []

    def assert_refused(self, reason, phrases=()):
        result = self.prepare()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("refusing: ", result.stderr)
        self.assertIn(reason, result.stderr)
        self.assertNotIn("wrote", result.stdout)
        self.assertEqual(self.phrases(), list(phrases))

    def test_cuts_one_mono_16k_phrase_per_utterance(self):
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("wrote 2 phrases", result.stdout)
        self.assertEqual(self.phrases(), ["phrase-01.raw", "phrase-02.raw"])
        for name, seconds in (("phrase-01.raw", 0.5), ("phrase-02.raw", 1.0)):
            size = os.path.getsize(os.path.join(self.fixture, name))
            self.assertAlmostEqual(size / 2 / 16000, seconds, delta=0.01)

    def test_refuses_without_consent(self):
        self.remove("CONSENT.md")
        self.assert_refused("CONSENT.md is missing")

    def test_refuses_without_manifest(self):
        self.remove("manifest.json")
        self.assert_refused("manifest.json is missing")

    def test_refuses_without_transcript(self):
        self.remove("transcript.jsonl")
        self.assert_refused("transcript.jsonl is missing")

    def test_refuses_a_case_without_its_wav(self):
        self.remove(CASE)
        self.assert_refused(f"manifest lists {CASE}")

    def test_refuses_24_bit_pcm(self):
        write_tone(os.path.join(self.recording, CASE), sample_width=3)
        self.assert_refused("is not 16-bit PCM WAV")

    def test_refuses_an_utterance_past_the_end_of_the_wav(self):
        self.write_transcript((0.5, 2.5))
        self.assert_refused("u001 ends at 2.5s")

    def test_refuses_an_utterance_that_ends_before_it_starts(self):
        self.write_transcript((1.0, 0.5))
        self.assert_refused("end must be after start")

    def test_refuses_a_phrase_under_320_bytes(self):
        # 5 ms is 80 samples, 160 bytes.
        self.write_transcript((0.5, 0.505))
        self.assert_refused("phrase-01.raw is 160 bytes", phrases=["phrase-01.raw"])

    def test_refuses_a_transcript_without_utterances(self):
        self.write("transcript.jsonl", "")
        self.assert_refused("produced no utterances")

    def test_refuses_a_fixture_directory_with_phrases_from_an_earlier_run(self):
        self.assertEqual(self.prepare().returncode, 0)
        self.write_transcript((0.0, 1.0))
        self.assert_refused("already holds phrase-*.raw", ["phrase-01.raw", "phrase-02.raw"])


if __name__ == "__main__":
    unittest.main()
