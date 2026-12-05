import assert from "node:assert/strict";
import test from "node:test";
import { pcmDurationMs, planStart, waitUntilMs } from "../src/schedule.js";

const step = (fields = {}) => ({ delayMs: 0, overlap: false, interruptMs: 0, ...fields });
const prev = { startedAt: 10_000, durationMs: 3_000 };

test("a normal step waits for the previous clip, then pauses delay_ms", () => {
  assert.deepEqual(planStart(step({ delayMs: 450 }), prev), {
    afterPrevEnd: true,
    delayMs: 450,
  });
});

test("the first step has no previous clip and just pauses", () => {
  assert.deepEqual(planStart(step({ delayMs: 700 }), undefined), {
    afterPrevEnd: true,
    delayMs: 700,
  });
});

test("overlap starts delay_ms after the previous clip started", () => {
  assert.deepEqual(planStart(step({ overlap: true, delayMs: 600 }), prev), {
    afterPrevEnd: false,
    atMs: 10_600,
  });
});

test("overlap with delay 0 starts with the previous clip (talk-over)", () => {
  assert.deepEqual(planStart(step({ overlap: true }), prev), {
    afterPrevEnd: false,
    atMs: 10_000,
  });
});

test("interrupt_ms starts that many ms before the previous clip ends", () => {
  // Clip runs 10_000..13_000; interrupting 250 ms early starts at 12_750.
  assert.deepEqual(planStart(step({ interruptMs: 250, delayMs: 900 }), prev), {
    afterPrevEnd: false,
    atMs: 12_750,
  });
});

test("an interrupt longer than the clip clamps to the clip's start", () => {
  assert.deepEqual(planStart(step({ interruptMs: 9_000 }), prev), {
    afterPrevEnd: false,
    atMs: 10_000,
  });
});

test("waitUntilMs never returns a negative wait", () => {
  assert.equal(waitUntilMs(1_500, 1_000), 500);
  assert.equal(waitUntilMs(900, 1_000), 0);
});

test("pcmDurationMs converts 48 kHz stereo bytes to milliseconds", () => {
  // 192000 bytes/s of playback; one second is 192000 bytes.
  assert.equal(pcmDurationMs(192_000, 192_000), 1_000);
  assert.equal(pcmDurationMs(96_000, 192_000), 500);
  assert.equal(pcmDurationMs(0, 192_000), 0);
});
