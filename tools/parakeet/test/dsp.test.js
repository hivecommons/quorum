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

test("prng is deterministic per seed and varies across seeds", () => {
  const a1 = prng(42);
  const a2 = prng(42);
  const b = prng(43);
  const seqA = [a1(), a1(), a1()];
  const seqA2 = [a2(), a2(), a2()];
  const seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqA2);
  assert.notDeepEqual(seqA, seqB);
  for (const v of [...seqA, ...seqB]) {
    assert.ok(v >= 0 && v < 1, `value ${v} outside [0, 1)`);
  }
});

test("rms is the root mean square, and zero for an empty signal", () => {
  assert.equal(rms([]), 0);
  assert.equal(rms([0.5, -0.5, 0.5, -0.5]), 0.5);
  assert.ok(Math.abs(rms([1, 2, 3]) - Math.sqrt((1 + 4 + 9) / 3)) < 1e-12);
});

test("scaleTo rescales a signal to the target RMS and leaves silence silent", () => {
  const x = Float32Array.from([0.1, -0.3, 0.2, -0.2]);
  const scaled = scaleTo(x, 0.25);
  assert.ok(Math.abs(rms(scaled) - 0.25) < 1e-6);
  assert.deepEqual([...scaleTo(Float32Array.from([0, 0, 0]), 0.5)], [0, 0, 0]);
});

test("pinkNoise is deterministic for a given random source and unit RMS", () => {
  const a = pinkNoise(4096, prng(7));
  const b = pinkNoise(4096, prng(7));
  assert.deepEqual([...a], [...b]);
  assert.equal(a.length, 4096);
  assert.ok(Math.abs(rms(a) - 1) < 0.01, `rms ${rms(a)} not ~1`);
});

test("mixAtSnr scales the noise to the requested SNR against the speech", () => {
  const sine = (length, period) =>
    Float32Array.from({ length }, (_, i) => Math.sin((2 * Math.PI * i) / period));
  const speech = sine(4000, 20);
  const noise = pinkNoise(4000, prng(11));
  const speechRms = rms(speech);
  for (const snrDb of [0, 5, 15]) {
    const mixed = mixAtSnr(speech, noise, snrDb);
    const added = mixed.map((v, i) => v - speech[i]);
    const expected = speechRms / 10 ** (snrDb / 20);
    assert.ok(
      Math.abs(rms(added) - expected) < expected * 0.05,
      `snr ${snrDb}: noise rms ${rms(added)} not ~${expected}`,
    );
  }
});

test("highPass removes a DC offset and lowPass smooths a fast square wave", () => {
  const rate = 16000;
  const dc = Float32Array.from({ length: 4000 }, () => 0.5);
  const high = highPass(dc, rate, 300);
  // After the filter's startup transient, a constant input settles to (near) zero.
  assert.ok(rms(high.subarray(1000)) < 0.01, `dc leaked through: rms ${rms(high.subarray(1000))}`);

  const square = Float32Array.from({ length: 4000 }, (_, i) => (Math.floor(i / 2) % 2 ? 1 : -1));
  const smooth = lowPass(square, rate, 3400);
  let peak = 0;
  for (const v of smooth.subarray(1000)) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak < 0.9, `4 kHz square not attenuated below 3.4 kHz: peak ${peak}`);
});

test("echo adds a delayed, attenuated copy at the rounded sample offset", () => {
  const rate = 1000; // 1 sample per ms, so a 10 ms tap lands exactly 10 samples later
  const impulse = new Float32Array(11); // echo keeps the input length, so leave room for the tap
  impulse[0] = 1;
  const out = echo(impulse, rate, [[10, 0.5]]);
  assert.equal(out.length, 11);
  assert.equal(out[0], 1);
  assert.equal(out[10], 0.5);
  assert.equal(out[5], 0);
});

test("pad prepends and appends the requested silence", () => {
  const x = Float32Array.from([1, 2, 3]);
  const out = pad(x, 1000, 100, 50);
  assert.equal(out.length, 3 + 100 + 50);
  assert.deepEqual([...out.subarray(100, 103)], [1, 2, 3]);
  assert.deepEqual([...out.subarray(0, 100)], new Array(100).fill(0));
  assert.deepEqual([...out.subarray(103)], new Array(50).fill(0));
});

test("limit caps the peak and leaves quiet signals untouched", () => {
  const quiet = Float32Array.from([0.1, -0.2]);
  assert.deepEqual([...limit(quiet)], [...quiet]); // untouched: bit-identical float32 values
  const loud = Float32Array.from([2.0, -1.0]);
  const capped = limit(loud);
  // float32 rounding, so compare with a tolerance well above 2^-24
  assert.ok(Math.abs(Math.max(...capped.map(Math.abs)) - 0.98) < 1e-6);
  assert.ok(Math.abs(capped[1] - -0.49) < 1e-6); // the scaling is uniform, not clipping
});

test("resample returns a copy at the same rate and interpolates to the new length", () => {
  const sine = (length, rate, freq) =>
    Float32Array.from({ length }, (_, i) => Math.sin((2 * Math.PI * freq * i) / rate));
  const x = Float32Array.from([0, 0.5, 1.0, 0.5]);
  const same = resample(x, 16000, 16000);
  assert.deepEqual([...same], [0, 0.5, 1.0, 0.5]);
  assert.notEqual(same, x);

  const tone = sine(4800, 24000, 100); // 100 Hz at 24 kHz
  const down = resample(tone, 24000, 16000);
  assert.equal(down.length, Math.floor((4800 * 16000) / 24000));
  // A 100 Hz sine survives the anti-alias low-pass (with its small phase lag) and lands on the
  // same frequency at the new rate.
  for (const i of [10, 50, 100, 200, 500]) {
    const expected = Math.sin((2 * Math.PI * 100 * i) / 16000);
    assert.ok(Math.abs(down[i] - expected) < 0.1, `sample ${i}: ${down[i]} vs ${expected}`);
  }
});
