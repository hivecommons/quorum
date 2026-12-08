import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeWav, parseWav, WavError } from "../src/wav.js";

test("parseWav reads what encodeWav writes", () => {
  const x = Float32Array.from([0, 0.5, -0.5, 0.25]);
  const { samples, sampleRate } = parseWav(encodeWav(x, 16000));
  assert.equal(sampleRate, 16000);
  assert.equal(samples.length, 4);
  samples.forEach((v, i) => assert.ok(Math.abs(v - x[i]) < 1e-4));
});

test("parseWav averages stereo to mono", () => {
  const w = encodeWav(Float32Array.from([0.5, -0.5, 0.25, 0.25]), 8000);
  w.writeUInt16LE(2, 22); // two channels, so two frames of L/R
  const { samples } = parseWav(w);
  assert.equal(samples.length, 2);
  assert.ok(Math.abs(samples[0]) < 1e-4);
  assert.ok(Math.abs(samples[1] - 0.25) < 1e-4);
});

test("parseWav rejects non-WAV and unsupported encodings", () => {
  assert.throws(() => parseWav(Buffer.from("hello world!")), WavError);
  const w = encodeWav(Float32Array.from([0]), 16000);
  w.writeUInt16LE(24, 34);
  assert.throws(() => parseWav(w), /unsupported/);
});
