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

/** RMS over the tail of a signal, so a filter's start-up transient is excluded. */
function tailRms(x, skip) {
  return rms(x.subarray(skip));
}

/** A sine of the given frequency at 1.0 peak, long enough for steady-state measurement. */
function sine(freq, sampleRate, seconds = 0.5) {
  const n = Math.round(seconds * sampleRate);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return x;
}

test("prng is deterministic per seed and stays in [0, 1)", () => {
  const a = prng(1234);
  const b = prng(1234);
  const first = Array.from({ length: 100 }, () => a());
  const again = Array.from({ length: 100 }, () => b());
  assert.deepEqual(again, first);
  for (const v of first) {
    assert.ok(v >= 0 && v < 1, `value out of range: ${v}`);
  }
});

test("prng varies across seeds and averages near one half", () => {
  const seq = (seed, n) => {
    const r = prng(seed);
    return Array.from({ length: n }, () => r());
  };
  assert.notDeepEqual(seq(1, 10), seq(2, 10));
  const r = prng(42);
  const n = 10_000;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += r();
  }
  const mean = sum / n;
  assert.ok(mean > 0.45 && mean < 0.55, `mean too far from 0.5: ${mean}`);
});

test("rms is zero for empty and silent input, and exact for constants", () => {
  assert.equal(rms([]), 0);
  assert.equal(rms(new Float32Array(100)), 0);
  assert.ok(Math.abs(rms(new Float32Array(64).fill(0.5)) - 0.5) < 1e-6);
  const alternating = Float32Array.from({ length: 64 }, (_, i) => (i % 2 ? -1 : 1));
  assert.ok(Math.abs(rms(alternating) - 1) < 1e-6);
});

test("scaleTo reaches the target RMS and leaves silence at zero", () => {
  const loud = new Float32Array(64).fill(2);
  assert.ok(Math.abs(rms(scaleTo(loud, 0.25)) - 0.25) < 1e-6);
  const silent = new Float32Array(64);
  assert.ok(rms(scaleTo(silent, 1)) === 0);
});

test("pinkNoise has unit RMS, finite bounded samples and honours its random source", () => {
  const n = 8192;
  const a = pinkNoise(n, prng(7));
  const b = pinkNoise(n, prng(7));
  const c = pinkNoise(n, prng(8));
  assert.equal(a.length, n);
  assert.ok(a instanceof Float32Array);
  assert.ok(Math.abs(rms(a) - 1) < 1e-4, `rms not unit: ${rms(a)}`);
  for (const v of a) {
    assert.ok(Number.isFinite(v) && Math.abs(v) < 10, `sample out of bounds: ${v}`);
  }
  assert.deepEqual(b, a); // same seed, same noise
  assert.notDeepEqual(c, a); // different seed, different noise
});

test("mixAtSnr keeps the speech length and hits the requested SNR", () => {
  const speech = Float32Array.from(
    { length: 4000 },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / 16000),
  );
  const noise = pinkNoise(8000, prng(99));
  for (const snrDb of [5, 15]) {
    const mix = mixAtSnr(speech, noise, snrDb);
    assert.equal(mix.length, speech.length);
    const residual = Float32Array.from(mix, (v, i) => v - speech[i]);
    // snrDb is how far the speech sits above the noise, so speech RMS over noise RMS.
    const measuredDb = 20 * Math.log10(rms(speech) / rms(residual));
    assert.ok(
      Math.abs(measuredDb - snrDb) < 0.1,
      `snr off: ${measuredDb} dB for target ${snrDb} dB`,
    );
  }
});

test("lowPass keeps length and attenuates highs far more than lows", () => {
  const fs = 16000;
  const lowTone = sine(80, fs);
  const highTone = sine(6000, fs);
  const lowOut = lowPass(lowTone, fs, 400);
  const highOut = lowPass(highTone, fs, 400);
  assert.equal(lowOut.length, lowTone.length);
  assert.equal(highOut.length, highTone.length);
  for (const v of lowOut) {
    assert.ok(Number.isFinite(v));
  }
  const skip = 1000;
  const passGain = tailRms(lowOut, skip) / rms(lowTone);
  const stopGain = tailRms(highOut, skip) / rms(highTone);
  assert.ok(passGain > 0.8, `passband gain too low: ${passGain}`);
  assert.ok(stopGain < 0.05, `stopband gain too high: ${stopGain}`);
  assert.ok(stopGain < passGain / 10, "highs not attenuated relative to lows");
});

test("highPass keeps length and attenuates lows far more than highs", () => {
  const fs = 16000;
  const lowTone = sine(150, fs);
  const highTone = sine(6000, fs);
  const lowOut = highPass(lowTone, fs, 3000);
  const highOut = highPass(highTone, fs, 3000);
  assert.equal(lowOut.length, lowTone.length);
  assert.equal(highOut.length, highTone.length);
  const skip = 1000;
  const stopGain = tailRms(lowOut, skip) / rms(lowTone);
  const passGain = tailRms(highOut, skip) / rms(highTone);
  assert.ok(passGain > 0.8, `passband gain too low: ${passGain}`);
  assert.ok(stopGain < 0.05, `stopband gain too high: ${stopGain}`);
  assert.ok(stopGain < passGain / 10, "lows not attenuated relative to highs");
});

test("echo adds delayed, attenuated copies and preserves length", () => {
  const fs = 16000;
  const x = new Float32Array(1000);
  x[0] = 1;
  const out = echo(x, fs, [
    [10, 0.5],
    [50, -0.25],
  ]);
  assert.equal(out.length, x.length);
  assert.equal(out[0], 1); // the dry impulse
  assert.equal(out[Math.round((10 / 1000) * fs)], 0.5); // first tap
  assert.equal(out[Math.round((50 / 1000) * fs)], -0.25); // second tap
  const untouched = out.filter((v, i) => i !== 0 && i !== 160 && i !== 800 && v !== 0);
  assert.equal(untouched.length, 0); // nothing but the impulse and its taps
});

test("pad prepends and appends silence of the requested length", () => {
  const fs = 16000;
  const x = Float32Array.from([0.25, -0.25, 0.5]);
  const out = pad(x, fs, 300, 200);
  assert.equal(out.length, Math.round(0.3 * fs) + x.length + Math.round(0.2 * fs));
  assert.equal(out[0], 0);
  assert.equal(out[out.length - 1], 0);
  assert.deepEqual(out.subarray(Math.round(0.3 * fs), Math.round(0.3 * fs) + x.length), x);
});

test("limit caps the peak and leaves in-range signals untouched", () => {
  const hot = Float32Array.from([0.5, -2, 1]);
  const capped = limit(hot);
  assert.ok(Math.abs(Math.abs(capped[1]) - 0.98) < 1e-6);
  assert.ok(Math.abs(capped[2] - 0.49) < 1e-6); // shape preserved: halves together
  const calm = Float32Array.from([0.1, -0.3, 0.2]);
  assert.deepEqual(limit(calm), calm);
});

test("resample is the identity at equal rates and scales length otherwise", () => {
  const x = Float32Array.from([0.1, -0.4, 0.6, 0.2]);
  const same = resample(x, 16000, 16000);
  assert.deepEqual(same, x);
  assert.notEqual(same, x); // a copy, not the input

  const dc = new Float32Array(1600).fill(0.5);
  const down = resample(dc, 16000, 8000);
  assert.equal(down.length, Math.floor((1600 * 8000) / 16000));
  for (const v of down.subarray(100)) {
    assert.ok(Math.abs(v - 0.5) < 1e-3, `downsampled DC drifted: ${v}`);
  }
  const up = resample(dc, 16000, 44100);
  assert.equal(up.length, Math.floor((1600 * 44100) / 16000));
  // The last output samples interpolate against the zeros implicitly past the signal end,
  // so judge the interior only.
  for (const v of up.subarray(0, up.length - 3)) {
    assert.ok(Math.abs(v - 0.5) < 1e-3, `upsampled DC drifted: ${v}`);
  }
});
