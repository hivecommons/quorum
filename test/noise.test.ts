import { describe, expect, it } from "vitest";
import { trimSilence } from "../src/audio.js";
import {
  FRAME_MS,
  HighPass,
  NoiseStats,
  RnnoiseFilter,
  SpeechFilter,
  SpeechGate,
  frameRms,
  type DenoiseFactory,
  type NoiseOptions,
} from "../src/discord/noise.js";
import type { Logger } from "../src/log.js";

const FRAME_SAMPLES = 320; // 20 ms at 16 kHz

function frame(value: number): Int16Array {
  return new Int16Array(FRAME_SAMPLES).fill(value);
}

function options(over: Partial<NoiseOptions> = {}): NoiseOptions {
  return {
    mode: "gate",
    threshold: 500,
    hangoverMs: 300,
    highpassHz: 0,
    floorRatio: 0,
    ...over,
  };
}

describe("frameRms", () => {
  it("measures the int16 root mean square and treats an empty frame as silence", () => {
    expect(frameRms(frame(0))).toBe(0);
    expect(frameRms(frame(-800))).toBe(800);
    expect(frameRms(new Int16Array([600, -600]))).toBe(600);
    expect(frameRms(new Int16Array(0))).toBe(0);
  });
});

describe("SpeechGate", () => {
  it("opens at the RMS threshold and stays closed below it", () => {
    const gate = new SpeechGate(options({ hangoverMs: 0 }));
    expect(gate.isSpeech(frame(499))).toBe(false);
    expect(gate.isSpeech(frame(500))).toBe(true);
    expect(gate.isSpeech(frame(0))).toBe(false);
  });

  it("keeps the gate open for the hangover after speech, then closes", () => {
    const gate = new SpeechGate(options({ hangoverMs: 3 * FRAME_MS }));
    expect(gate.isSpeech(frame(1000))).toBe(true);
    const after = [0, 100, 200, 300, 400].map((v) => gate.isSpeech(frame(v)));
    // Three hangover frames pass, then the quiet frames are dropped.
    expect(after).toEqual([true, true, true, false, false]);
  });

  it("learns a background floor from quiet frames and raises the effective threshold", () => {
    const gate = new SpeechGate(options({ hangoverMs: 0, floorRatio: 2 }));
    for (let i = 0; i < 10; i++) {
      expect(gate.isSpeech(frame(300))).toBe(false);
    }
    expect(gate.floor).toBe(300);
    expect(gate.effectiveThreshold).toBe(600);
    expect(gate.isSpeech(frame(550))).toBe(false);
    expect(gate.isSpeech(frame(700))).toBe(true);
  });

  it("leaves the threshold fixed when the adaptive floor is disabled", () => {
    const gate = new SpeechGate(options({ floorRatio: 0 }));
    for (let i = 0; i < 50; i++) gate.isSpeech(frame(300));
    expect(gate.floor).toBe(0);
    expect(gate.effectiveThreshold).toBe(500);
  });
});

describe("HighPass", () => {
  it("removes a constant DC offset while keeping the onset", () => {
    const out = new HighPass(80).process(frame(1000));
    expect(out[0]).toBeGreaterThan(900);
    expect(Math.abs(out[out.length - 1] ?? 0)).toBeLessThan(2);
  });

  it("carries state across frames", () => {
    const hp = new HighPass(80);
    hp.process(frame(1000));
    const second = hp.process(frame(1000));
    expect(Math.abs(second[second.length - 1] ?? 0)).toBeLessThan(2);
  });
});

describe("SpeechFilter", () => {
  it("drops a noise-only buffer to silence, so zero frames are uploaded", () => {
    const filter = new SpeechFilter(options());
    const parts: Int16Array[] = [];
    for (let i = 0; i < 100; i++) {
      // Deterministic low-level room noise, below the 500 threshold.
      const noise = new Int16Array(FRAME_SAMPLES);
      for (let s = 0; s < noise.length; s++) noise[s] = ((i * 31 + s * 17) % 400) - 200;
      const out = filter.process(noise);
      expect(out.speech).toBe(false);
      parts.push(out.samples);
    }
    const joined = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      joined.set(p, at);
      at += p.length;
    }
    expect(filter.stats.snapshot()).toMatchObject({
      framesReceived: 100,
      framesPassed: 0,
      framesDropped: 100,
      droppedMs: 2000,
    });
    expect(joined.every((v) => v === 0)).toBe(true);
    expect(trimSilence(joined, 500).samples).toHaveLength(0);
  });

  it("keeps speech frames and reports how much noise it dropped", () => {
    const filter = new SpeechFilter(options({ hangoverMs: 0 }));
    const speech = frame(1200);
    for (let i = 0; i < 10; i++) {
      const out = filter.process(speech);
      expect(out.speech).toBe(true);
      expect(out.samples).toBe(speech);
    }
    for (let i = 0; i < 5; i++) filter.process(frame(100));
    expect(filter.stats.snapshot()).toMatchObject({
      framesReceived: 15,
      framesPassed: 10,
      framesDropped: 5,
      droppedMs: 100,
    });
  });

  it("passes every frame untouched when noise suppression is off", () => {
    const filter = new SpeechFilter(options({ mode: "off", threshold: 100_000 }));
    const quiet = frame(10);
    for (let i = 0; i < 5; i++) {
      const out = filter.process(quiet);
      expect(out.speech).toBe(true);
      expect(out.samples).toBe(quiet);
    }
    expect(filter.stats.snapshot()).toMatchObject({ framesPassed: 5, framesDropped: 0 });
  });
});

describe("RnnoiseFilter", () => {
  /** A deterministic stand-in: halves each sample in place and reports a fixed VAD. */
  const fakeFactory = (): DenoiseFactory => ({
    frameSize: 6,
    create: () => ({
      processFrame: (f: Float32Array) => {
        for (let i = 0; i < f.length; i++) f[i] = (f[i] ?? 0) / 2;
        return 0.75;
      },
      destroy: () => undefined,
    }),
  });

  it("keeps the input length and shape and exposes the VAD score", () => {
    const input = new Int16Array(FRAME_SAMPLES).fill(1000);
    const filter = new RnnoiseFilter(fakeFactory());
    const out = filter.process(input);
    expect(out.length).toBe(input.length);
    expect(filter.vad).toBe(0.75);
    expect(out.every((v) => v === 500)).toBe(true);
  });

  it("is deterministic for the same input", () => {
    const input = new Int16Array(FRAME_SAMPLES);
    for (let i = 0; i < input.length; i++) input[i] = (i % 2000) - 1000;
    const a = new RnnoiseFilter(fakeFactory()).process(input);
    const b = new RnnoiseFilter(fakeFactory()).process(input);
    expect([...a]).toEqual([...b]);
  });

  it("lets the denoiser's VAD open the gate for audio below the energy threshold", () => {
    const filter = new SpeechFilter(options({ hangoverMs: 0 }), new RnnoiseFilter(fakeFactory()));
    // 250 RMS is below the 500 energy threshold, but the fake reports VAD 0.75.
    const out = filter.process(frame(250));
    expect(out.speech).toBe(true);
  });
});

describe("NoiseStats", () => {
  it("logs at most once per interval and resets the window", () => {
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      debug: () => undefined,
      info: (msg, fields) => lines.push({ msg, fields }),
      warn: () => undefined,
      error: () => undefined,
    };
    const stats = new NoiseStats();
    for (let i = 0; i < 3; i++) stats.record(true, FRAME_SAMPLES);
    stats.record(false, FRAME_SAMPLES);
    stats.maybeLog(log, "speaker-1", 1000, 1000);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toEqual({
      speaker: "speaker-1",
      frames_received: 4,
      frames_passed: 3,
      frames_dropped: 1,
      dropped_ms: 20,
    });
    // Too soon (and the window is now empty): no second line.
    stats.record(true, FRAME_SAMPLES);
    stats.maybeLog(log, "speaker-1", 1500, 1000);
    expect(lines).toHaveLength(1);
    stats.maybeLog(log, "speaker-1", 2001, 1000);
    expect(lines).toHaveLength(2);
  });

  it("does not log for an interval of zero, and logs the final line at debug", () => {
    const info: string[] = [];
    const debug: string[] = [];
    const log: Logger = {
      debug: (msg) => debug.push(msg),
      info: (msg) => info.push(msg),
      warn: () => undefined,
      error: () => undefined,
    };
    const stats = new NoiseStats();
    stats.record(false, FRAME_SAMPLES);
    stats.maybeLog(log, "s", 1000, 0);
    stats.logFinal(log, "s");
    expect(info).toHaveLength(0);
    expect(debug).toHaveLength(1);
    new NoiseStats().logFinal(log, "empty");
    expect(debug).toHaveLength(1);
  });
});
