import assert from "node:assert/strict";
import test from "node:test";
import {
  OPUS_FRAME_BYTES,
  OPUS_FRAME_SAMPLES,
  mixWhiteNoise,
  pcmFrames,
  pcmRms,
  upsampleToStereo48k,
} from "../src/audio.js";

function mono24k(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((value, i) => buf.writeInt16LE(value, i * 2));
  return buf;
}

function stereoPairs(buffer) {
  const pairs = [];
  for (let at = 0; at + 3 < buffer.length; at += 4) {
    pairs.push([buffer.readInt16LE(at), buffer.readInt16LE(at + 2)]);
  }
  return pairs;
}

test("Discord frames are 20 ms of 48 kHz stereo s16le", () => {
  assert.equal(OPUS_FRAME_SAMPLES, 960);
  assert.equal(OPUS_FRAME_BYTES, 3840);
});

test("upsamples 24 kHz mono to 48 kHz stereo with linear interpolation", () => {
  const out = upsampleToStereo48k(mono24k([0, 1000]));
  assert.equal(out.length, 2 * 2 * 4); // 2 input samples -> 4 stereo frames -> 4 bytes each
  assert.deepEqual(stereoPairs(out), [
    [0, 0],
    [500, 500],
    [1000, 1000],
    [1000, 1000],
  ]);
});

test("ignores a trailing odd byte", () => {
  const odd = Buffer.concat([mono24k([10]), Buffer.from([0x7f])]);
  assert.equal(upsampleToStereo48k(odd).length, 8);
});

test("splits into frames and pads the final partial frame with silence", () => {
  const oneFrame = Buffer.alloc(OPUS_FRAME_BYTES);
  const frames = pcmFrames(Buffer.concat([oneFrame, oneFrame, Buffer.alloc(100, 0x7f)]));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].length, OPUS_FRAME_BYTES);
  assert.equal(frames[2].length, OPUS_FRAME_BYTES);
  assert.equal(
    frames[2].subarray(100).every((byte) => byte === 0),
    true,
  );
});

test("returns one frame per 20 ms and none for empty input", () => {
  assert.equal(pcmFrames(Buffer.alloc(OPUS_FRAME_BYTES * 5)).length, 5);
  assert.deepEqual(pcmFrames(Buffer.alloc(0)), []);
});

function tone(samples, amplitude) {
  return mono24k(
    Array.from({ length: samples }, (_, i) =>
      Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 24_000)),
    ),
  );
}

function noiseOf(noisy, clean) {
  const out = Buffer.alloc(clean.length);
  for (let at = 0; at < clean.length; at += 2) {
    out.writeInt16LE(noisy.readInt16LE(at) - clean.readInt16LE(at), at);
  }
  return out;
}

test("mixes a white-noise bed at the requested SNR", () => {
  const clean = tone(24_000, 8000);
  const noisy = mixWhiteNoise(clean, 8, 7);
  assert.equal(noisy.length, clean.length);
  const snr = 20 * Math.log10(pcmRms(clean) / pcmRms(noiseOf(noisy, clean)));
  assert.ok(Math.abs(snr - 8) < 0.25, `measured ${snr.toFixed(2)} dB`);
});

test("the noise bed is deterministic per seed and leaves the input untouched", () => {
  const clean = tone(4800, 6000);
  const copy = Buffer.from(clean);
  assert.deepEqual(mixWhiteNoise(clean, 8, 3), mixWhiteNoise(clean, 8, 3));
  assert.notDeepEqual(mixWhiteNoise(clean, 8, 3), mixWhiteNoise(clean, 8, 4));
  assert.deepEqual(clean, copy);
});

test("a silent clip gets no noise and loud sums clamp to s16", () => {
  assert.deepEqual(mixWhiteNoise(Buffer.alloc(960), 8), Buffer.alloc(960));
  assert.equal(pcmRms(Buffer.alloc(0)), 0);
  const loud = mixWhiteNoise(mono24k(Array(2000).fill(32_000)), -10, 1);
  for (let at = 0; at < loud.length; at += 2) {
    const v = loud.readInt16LE(at);
    assert.ok(v >= -32_768 && v <= 32_767);
  }
});
