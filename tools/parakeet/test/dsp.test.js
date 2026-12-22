import assert from "node:assert/strict";
import { test } from "node:test";
import {
  echo,
  highPass,
  limit,
  lowPass,
  mixAtSnr,
  pad,
  pinkNoise,
  prng,
  resample,
  rms,
  scaleTo,
} from "../src/dsp.js";

const seq = (rand, n) => Array.from({ length: n }, () => rand());

test("prng is deterministic per seed and varies across seeds", () => {
  const a = seq(prng(42), 8);
  const b = seq(prng(42), 8);
  const c = seq(prng(7), 8);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  for (const v of a) {
    assert.ok(v >= 0 && v < 1);
  }
});

test("rms is zero on empty and silent signals, 0.5 on alternating ±0.5", () => {
  assert.equal(rms(Float32Array.from([])), 0);
  assert.equal(rms(Float32Array.from([0, 0, 0])), 0);
  assert.ok(Math.abs(rms(Float32Array.from([0.5, -0.5, 0.5, -0.5])) - 0.5) < 1e-6);
});

test("pinkNoise returns a finite unit-RMS signal of the requested length", () => {
  const n = pinkNoise(5000, prng(1));
  assert.ok(n instanceof Float32Array);
  assert.equal(n.length, 5000);
  n.forEach((v) => assert.ok(Number.isFinite(v)));
  assert.ok(Math.abs(rms(n) - 1) < 1e-3);
});

test("scaleTo hits the target RMS and leaves silence at zero", () => {
  const s = scaleTo(Float32Array.from([1, -1, 1, -1]), 0.1);
  assert.ok(Math.abs(rms(s) - 0.1) < 1e-6);
  assert.deepEqual(Array.from(scaleTo(Float32Array.from([0, 0]), 1)), [0, 0]);
});

test("mixAtSnr scales the noise to the requested SNR against the speech RMS", () => {
  const speech = Float32Array.from({ length: 4000 }, () => 0.5); // RMS 0.5
  const mixed = mixAtSnr(speech, pinkNoise(4000, prng(3)), 20); // noise target 0.05
  const noise = mixed.map((v, i) => v - speech[i]);
  assert.equal(mixed.length, speech.length);
  assert.ok(Math.abs(rms(noise) - 0.05) < 1e-3);
});

test("highPass removes DC and keeps its input length", () => {
  const dc = Float32Array.from({ length: 1000 }, () => 0.5);
  const hp = highPass(dc, 16000, 300);
  assert.equal(hp.length, dc.length);
  assert.ok(rms(hp.subarray(900)) < 1e-6); // tail, past the transient
});

test("lowPass attenuates near-Nyquist content and passes low frequencies", () => {
  const alt = Float32Array.from({ length: 2000 }, (_, i) => (i % 2) * 2 - 1);
  assert.ok(rms(lowPass(alt, 16000, 3400)) < 0.05);
  const sine = Float32Array.from({ length: 2000 }, (_, i) => Math.sin((2 * Math.PI * 100 * i) / 16000));
  const out = rms(lowPass(sine, 16000, 3400));
  assert.ok(Math.abs(out - rms(sine)) / rms(sine) < 0.01);
});

test("echo adds delayed attenuated copies and leaves the pre-delay start intact", () => {
  const x = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const e = echo(x, 1000, [[10, 0.5]]); // 10 ms at 1 kHz = 10 samples
  assert.equal(e.length, x.length);
  for (let i = 0; i < 10; i++) {
    assert.equal(e[i], x[i]);
  }
  assert.ok(Math.abs(e[10] - 0.5) < 1e-6);
});

test("pad prepends and appends silence of the requested length", () => {
  const p = pad(Float32Array.from([1, 2, 3]), 1000, 100, 50);
  assert.equal(p.length, 153);
  assert.deepEqual(Array.from(p), [
    ...Array(100).fill(0),
    1,
    2,
    3,
    ...Array(50).fill(0),
  ]);
});

test("limit clamps the peak to 0.98 and leaves quieter signals alone", () => {
  const lim = limit(Float32Array.from([0.5, 2, -3]));
  lim.forEach((v) => assert.ok(Math.abs(v) <= 0.98 + 1e-6));
  const quiet = limit(Float32Array.from([0.1, -0.1]));
  assert.ok(Math.abs(quiet[0] - 0.1) < 1e-6 && Math.abs(quiet[1] + 0.1) < 1e-6);
});

test("resample is a copy at the same rate, interpolates up and halves length down", () => {
  const same = resample(Float32Array.from([1, 2]), 16000, 16000);
  assert.deepEqual(Array.from(same), [1, 2]);
  assert.notEqual(same, resample(Float32Array.from([1, 2]), 16000, 16000));
  const up = resample(Float32Array.from([0, 1]), 2, 4);
  assert.ok(up.every((v, i) => Math.abs(v - [0, 0.5, 1, 0.5][i]) < 1e-6));
  const down = resample(new Float32Array(160), 16000, 8000);
  assert.equal(down.length, 80);
});
