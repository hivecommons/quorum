/**
 * Cadence planning: when does a step start relative to the step before it?
 *
 * Normal steps wait for the previous voice clip to finish, then pause `delay_ms`, exactly as the
 * original sequential runner did. Two fields make the timing realistic:
 *
 * - `overlap: true` does not wait for the previous clip. The step starts `delay_ms` after the
 *   previous voice clip *started*, so a short gap (or a negative one, i.e. talk-over) is possible.
 * - `interrupt_ms: N` waits until the previous clip has N ms left and starts then. `delay_ms` is
 *   ignored for such a step; the interrupt offset is measured against the previous clip's end.
 *
 * Both are only meaningful when there is a previous voice clip. With no previous clip (the first
 * line, or only chat lines so far) the plan is a plain `delay_ms` pause.
 *
 * `planStart` is pure so the timing math is unit-testable without Discord, TTS or timers.
 */

/**
 * @param {object} step normalized step ({delayMs, overlap, interruptMs})
 * @param {{startedAt:number, durationMs:number}|null} prev previous voice clip, if any
 * @returns {{afterPrevEnd:true, delayMs:number}|{afterPrevEnd:false, atMs:number}}
 */
export function planStart(step, prev) {
  if (!prev) return { afterPrevEnd: true, delayMs: step.delayMs };
  if (step.interruptMs > 0) {
    // Start before the previous clip's estimated end. Clamp to the previous start: an interrupt
    // longer than the clip means "as early as possible", never a time before the clip began.
    const atMs = Math.max(prev.startedAt, prev.startedAt + prev.durationMs - step.interruptMs);
    return { afterPrevEnd: false, atMs };
  }
  if (step.overlap) {
    return { afterPrevEnd: false, atMs: prev.startedAt + step.delayMs };
  }
  return { afterPrevEnd: true, delayMs: step.delayMs };
}

/** How long to wait before `atMs`, given the current time. Never negative. */
export function waitUntilMs(atMs, nowMs) {
  return Math.max(0, atMs - nowMs);
}

/** Playback length of a 48 kHz stereo s16le buffer, in milliseconds. */
export function pcmDurationMs(stereoBytes, bytesPerSecond) {
  if (!stereoBytes || !bytesPerSecond) return 0;
  return (stereoBytes / bytesPerSecond) * 1000;
}
