// Unit tests for the fixture DSP: a silent regression here changes the synthetic fixture every
// scorecard run is measured against, skewing the Parakeet-vs-Whisper comparison without any
// test failing (#216).
import assert from "node:assert/strict";
import test from "node:test";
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

const RATE = 16_000;

test("prng is deterministic for a seed and varies across seeds", () => {
  const a = prng(42);
  const b = prng(42);
  const c = prng(43);
  const draw = (r) => Array.from({ length: 100 }, () => r());
  const first = draw(a);
  assert.deepEqual(first, draw(b));
  assert.notDeepEqual(first, draw(c));
  for (const value of first) {
    assert.ok(value >= 0 && value < 1, `value out of [0, 1): ${value}`);
  }
});

test("rms is 0 on empty and silence, and exact on constants", () => {
  assert.equal(rms([]), 0);
  assert.equal(rms(new Float32Array(64)), 0);
  assert.equal(rms(new Float32Array(64).fill(0.5)), 0.5);
  const alternating = Float32Array.from({ length: 64 }, (_, i) => (i % 2 ? -1 : 1));
  assert.ok(Math.abs(rms(alternating) - 1) < 1e-6);
});

test("pinkNoise has unit RMS and stays bounded", () => {
  const noise = pinkNoise(10_000, prng(7));
  assert.equal(noise.length, 10_000);
  assert.ok(Math.abs(rms(noise) - 1) < 1e-5, `rms ${rms(noise)}`);
  // Generous bound: it is a runaway-filter (NaN or exploding) guard, not a tightness claim.
  for (const value of noise) {
    assert.ok(Math.abs(value) < 10, `sample out of bounds: ${value}`);
  }
  // The same seed rebuilds the same fixture (that is the point of the PRNG).
  assert.deepEqual(noise, pinkNoise(10_000, prng(7)));
});

test("scaleTo rescales RMS and leaves silence at zero", () => {
  const scaled = scaleTo(new Float32Array(100).fill(0.25), 2);
  assert.ok(Math.abs(rms(scaled) - 2) < 1e-6);
  assert.ok(scaleTo(new Float32Array(100), 2).every((v) => v === 0));
});

test("mixAtSnr scales the noise to the requested SNR against the speech", () => {
  const speech = pinkNoise(4_000, prng(1));
  const noise = pinkNoise(4_000, prng(2));
  for (const snrDb of [0, 20]) {
    const mixed = mixAtSnr(speech, noise, snrDb);
    assert.equal(mixed.length, speech.length);
    const added = Float32Array.from(mixed, (v, i) => v - speech[i]);
    const measured = Math.log10(rms(speech) / rms(added)) * 20;
    assert.ok(Math.abs(measured - snrDb) < 0.01, `measured ${measured} dB, asked ${snrDb} dB`);
  }
});

test("lowPass keeps DC and highPass removes it", () => {
  const dc = new Float32Array(2_000).fill(0.5);
  const low = lowPass(dc, RATE, 300);
  const high = highPass(dc, RATE, 300);
  assert.equal(low.length, dc.length);
  assert.equal(high.length, dc.length);
  assert.ok(Math.abs(low[low.length - 1] - 0.5) < 1e-3, `dc gain ${low[low.length - 1]}`);
  assert.ok(Math.abs(high[high.length - 1]) < 1e-3, `dc leak ${high[high.length - 1]}`);
});

test("echo copies an impulse to each tap at the tap gain", () => {
  const impulse = new Float32Array(4_000);
  impulse[0] = 1;
  const delayed = echo(impulse, RATE, [[100, 0.5]]);
  assert.equal(delayed.length, impulse.length);
  const at = Math.round((100 / 1000) * RATE);
  assert.ok(Math.abs(delayed[at] - 0.5) < 1e-6, `tap sample ${delayed[at]}`);
  // Everything between the impulse and its copy is untouched.
  assert.ok(delayed.slice(1, at).every((v) => v === 0));
});

test("pad adds silence of the requested length either side", () => {
  const signal = new Float32Array([1, 2, 3]);
  const before = Math.round(0.01 * RATE);
  const after = Math.round(0.02 * RATE);
  const padded = pad(signal, RATE, 10, 20);
  assert.equal(padded.length, signal.length + before + after);
  assert.deepEqual(Array.from(padded.slice(before, before + signal.length)), [1, 2, 3]);
  assert.ok(padded.slice(0, before).every((v) => v === 0));
  assert.ok(padded.slice(before + signal.length).every((v) => v === 0));
});

test("limit leaves quiet signals alone and peak-limits loud ones", () => {
  const quiet = new Float32Array([0.1, -0.2, 0.3]);
  assert.deepEqual(limit(quiet), quiet);
  const loud = limit(new Float32Array([1.0, -2.0, 0.5]));
  const peak = Math.max(...Array.from(loud, Math.abs));
  assert.ok(Math.abs(peak - 0.98) < 1e-6, `peak ${peak}`);
});

test("resample is the identity at the same rate and rescales length otherwise", () => {
  const signal = pinkNoise(2_400, prng(3));
  const same = resample(signal, RATE, RATE);
  assert.deepEqual(Array.from(same), Array.from(signal));
  const down = resample(signal, 24_000, 16_000);
  assert.equal(down.length, Math.floor((2_400 * 16_000) / 24_000));
  const peak = Math.max(...Array.from(signal, Math.abs));
  assert.ok(
    down.every((v) => Math.abs(v) <= peak * 1.5),
    "resampled sample out of bounds",
  );
});
