// Small deterministic DSP for the synthetic fixture: seeded noise, gain, filters and echo.

/** mulberry32: a seeded uniform [0, 1) source, so every run builds the same fixture. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rms(x) {
  let s = 0;
  for (const v of x) {
    s += v * v;
  }
  return x.length === 0 ? 0 : Math.sqrt(s / x.length);
}

/** Pink-ish noise (Paul Kellet's economy filter over white noise), unit RMS. */
export function pinkNoise(n, random) {
  const out = new Float32Array(n);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  for (let i = 0; i < n; i++) {
    const w = random() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    out[i] = b0 + b1 + b2 + w * 0.1848;
  }
  return scaleTo(out, 1);
}

export function scaleTo(x, targetRms) {
  const r = rms(x);
  const g = r === 0 ? 0 : targetRms / r;
  return x.map((v) => v * g);
}

/** speech + noise with the noise scaled to the given SNR in dB (against the speech RMS). */
export function mixAtSnr(speech, noise, snrDb) {
  const target = rms(speech) / 10 ** (snrDb / 20);
  const n = scaleTo(noise.subarray(0, speech.length), target);
  return speech.map((v, i) => v + n[i]);
}

/** RBJ biquad, run in place over a copy. */
function biquad(x, b0, b1, b2, a0, a1, a2) {
  const out = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const y = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = x[i];
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

export function highPass(x, sampleRate, f0, q = 0.707) {
  const w = (2 * Math.PI * f0) / sampleRate;
  const alpha = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  return biquad(x, (1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + alpha, -2 * c, 1 - alpha);
}

export function lowPass(x, sampleRate, f0, q = 0.707) {
  const w = (2 * Math.PI * f0) / sampleRate;
  const alpha = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  return biquad(x, (1 - c) / 2, 1 - c, (1 - c) / 2, 1 + alpha, -2 * c, 1 - alpha);
}

/** Add delayed, attenuated copies: a crude small-room echo. taps: [[delayMs, gain], ...] */
export function echo(x, sampleRate, taps) {
  const out = Float32Array.from(x);
  for (const [ms, g] of taps) {
    const d = Math.round((ms / 1000) * sampleRate);
    for (let i = d; i < x.length; i++) {
      out[i] += g * x[i - d];
    }
  }
  return out;
}

export function pad(x, sampleRate, beforeMs, afterMs) {
  const a = Math.round((beforeMs / 1000) * sampleRate);
  const b = Math.round((afterMs / 1000) * sampleRate);
  const out = new Float32Array(a + x.length + b);
  out.set(x, a);
  return out;
}

/** Peak-limit to avoid clipping when writing the wave. */
export function limit(x, peak = 0.98) {
  let m = 0;
  for (const v of x) {
    m = Math.max(m, Math.abs(v));
  }
  return m <= peak ? x : x.map((v) => (v * peak) / m);
}

/**
 * Resample by linear interpolation, after a 4th-order low-pass at 0.45 of the output rate when
 * downsampling (Kokoro speaks at 24 kHz, the engines want 16 kHz).
 */
export function resample(x, fromRate, toRate) {
  if (fromRate === toRate) {
    return Float32Array.from(x);
  }
  let src = x;
  if (toRate < fromRate) {
    const cut = 0.45 * toRate;
    src = lowPass(lowPass(x, fromRate, cut), fromRate, cut);
  }
  const n = Math.floor((x.length * toRate) / fromRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = (i * fromRate) / toRate;
    const j = Math.floor(p);
    const f = p - j;
    out[i] = src[j] * (1 - f) + (j + 1 < src.length ? src[j + 1] : 0) * f;
  }
  return out;
}
