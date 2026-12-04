import assert from "node:assert/strict";
import test from "node:test";
import {
  OPUS_FRAME_BYTES,
  OPUS_FRAME_SAMPLES,
  pcmFrames,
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
