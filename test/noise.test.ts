import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { trimSilence } from "../src/audio.js";
import {
  FRAME_MS,
  NOISE_SAMPLE_RATE,
  HighPass,
  NoiseStats,
  RnnoiseFilter,
  SpeechFilter,
  SpeechGate,
  asWebTarget,
  frameRms,
  loadRnnoise,
  type DenoiseFactory,
  type NoiseOptions,
} from "../src/discord/noise.js";
import { silentLogger, type Logger } from "../src/log.js";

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

  it("falls back to the gate, keeping the audio, when RNNoise throws at runtime", () => {
    const failing: DenoiseFactory = {
      frameSize: 6,
      create: () => ({
        processFrame: () => {
          throw new Error("wasm trap");
        },
      }),
    };
    const errors: unknown[] = [];
    const filter = new SpeechFilter(options(), new RnnoiseFilter(failing), (err) =>
      errors.push(err),
    );
    const speech = frame(1200);
    expect(filter.stats.snapshot().denoiser).toBe(true);
    expect(filter.process(speech)).toMatchObject({ speech: true, samples: speech });
    // The counters now show the stream running on the gate alone.
    expect(filter.stats.snapshot().denoiser).toBe(false);
    expect(filter.process(speech)).toMatchObject({ speech: true, samples: speech });
    expect(errors).toHaveLength(1);
  });

  it("reports the denoiser as on in the counters when a denoiser is supplied", () => {
    const filter = new SpeechFilter(options(), new RnnoiseFilter(fakeFactory()));
    expect(filter.stats.snapshot().denoiser).toBe(true);
    expect(new SpeechFilter(options()).stats.snapshot().denoiser).toBe(false);
  });
});

/** A logger that keeps each line's level and message. */
function capture(): { log: Logger; lines: { level: string; msg: string }[] } {
  const lines: { level: string; msg: string }[] = [];
  const at = (level: string) => (msg: string) => {
    lines.push({ level, msg });
  };
  return {
    lines,
    log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") },
  };
}

describe("loadRnnoise", () => {
  it("falls back with one warning when RNNoise cannot load", async () => {
    const { log, lines } = capture();
    const engine = await loadRnnoise(log, () => Promise.reject(new Error("no module")));
    expect(engine).toBeUndefined();
    expect(lines).toEqual([
      {
        level: "warn",
        msg: "discord: RNNoise failed to load; noise suppression falls back to the energy gate",
      },
    ]);
  });

  it("defines WorkerGlobalScope only while the loader starts, and keeps an existing one", () => {
    const g = globalThis as { WorkerGlobalScope?: unknown };
    expect(g.WorkerGlobalScope).toBeUndefined();
    expect(asWebTarget(() => typeof g.WorkerGlobalScope)).toBe("object");
    expect(g.WorkerGlobalScope).toBeUndefined();
    const existing = {};
    g.WorkerGlobalScope = existing;
    try {
      expect(asWebTarget(() => g.WorkerGlobalScope)).toBe(existing);
      expect(g.WorkerGlobalScope).toBe(existing);
    } finally {
      delete g.WorkerGlobalScope;
    }
  });
});

describe("bundled RNNoise", () => {
  /** Deterministic white noise (uniform), `rms` on the int16 scale. */
  function whiteNoise(seed: number, rms: number): () => Int16Array {
    let state = seed;
    const peak = rms * Math.sqrt(3);
    return () => {
      const out = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < out.length; i++) {
        // xorshift32
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        out[i] = Math.round((state / 4_294_967_296) * 2 * peak - peak);
      }
      return out;
    };
  }

  it("loads in Node from the installed dependency with its 480-sample frame", async () => {
    const { log, lines } = capture();
    const engine = await loadRnnoise(log);
    expect(engine?.frameSize).toBe(480);
    expect(lines.map((l) => l.level)).toEqual(["info"]);
    expect((globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope).toBeUndefined();
  });

  it("removes a white-noise bed that the energy gate alone lets through", async () => {
    const engine = await loadRnnoise(silentLogger);
    if (!engine) throw new Error("RNNoise did not load");
    const gateOnly = new SpeechFilter(options());
    const denoised = new SpeechFilter(options(), new RnnoiseFilter(engine));
    const next = whiteNoise(7, 2000);
    const warmupFrames = 50;
    let inSum = 0;
    let outSum = 0;
    let measured = 0;
    let rnnoiseMs = 0;
    for (let i = 0; i < 200; i++) {
      const noise = next();
      gateOnly.process(noise);
      const started = performance.now();
      const out = denoised.process(noise);
      rnnoiseMs += performance.now() - started;
      if (i >= warmupFrames) {
        inSum += frameRms(noise) ** 2;
        outSum += frameRms(out.samples) ** 2;
        measured += 1;
      }
    }
    // The 2000 RMS bed is far above the 500 threshold: the gate alone passes every frame.
    expect(gateOnly.stats.snapshot().framesDropped).toBe(0);
    const inRms = Math.sqrt(inSum / measured);
    const outRms = Math.sqrt(outSum / measured);
    expect(outRms).toBeLessThan(inRms / 3);
    // Reported, not asserted: CI runners vary. Visible in the test job's output.
    console.log(
      `RNNoise white-noise bed: ${(20 * Math.log10(inRms / Math.max(outRms, 1))).toFixed(1)} dB ` +
        `removed, ${(rnnoiseMs / 200).toFixed(3)} ms per 20 ms frame`,
    );
  });
});

/**
 * The acceptance fixture from hivecommons/hive#21487: a voiced synthetic talker over a
 * deterministic white-noise bed at 8 dB SNR, the level live testing heard nothing through.
 * The mixture has a noise-only head and tail so a filter's residual noise can be measured on
 * its own; the middle is speech plus the same bed. Both filters see identical frames.
 */
describe("8 dB SNR speech fixture", () => {
  const SPEECH_SECONDS = 1.0;
  const MARGIN_SECONDS = 0.2;
  const TARGET_SNR_DB = 8;
  const SPEECH_F0 = 120;

  /** Voiced harmonic stack under a raised-cosine syllable envelope, samples in [-1, 1]. */
  function speechSignal(length: number): Float32Array {
    const syllables: [number, number][] = [
      [0.0, 0.26],
      [0.34, 0.6],
      [0.68, 0.94],
    ];
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const t = i / NOISE_SAMPLE_RATE;
      let envelope = 0;
      for (const [start, end] of syllables) {
        if (t >= start && t <= end) {
          envelope = Math.max(envelope, Math.sin((Math.PI * (t - start)) / (end - start)));
        }
      }
      if (envelope === 0) continue;
      let value = 0;
      for (let h = 1; h <= 6; h++) {
        value += Math.sin(2 * Math.PI * SPEECH_F0 * h * t + h * 0.7) / h;
      }
      out[i] = (envelope * value) / 2;
    }
    return out;
  }

  /** Deterministic uniform white noise, seeded xorshift32. */
  function noiseSignal(length: number, seed: number): Float32Array {
    let state = seed;
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      out[i] = (state / 4_294_967_296) * 2 - 1;
    }
    return out;
  }

  function power(samples: ArrayLike<number>): number {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i] ?? 0;
      sum += v * v;
    }
    return samples.length === 0 ? 0 : sum / samples.length;
  }

  function toInt16Float(samples: Float32Array): Int16Array {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      out[i] = Math.max(-32_768, Math.min(32_767, Math.round(samples[i] ?? 0)));
    }
    return out;
  }

  const MARGIN_SAMPLES = MARGIN_SECONDS * NOISE_SAMPLE_RATE;
  const SPEECH_SAMPLES = SPEECH_SECONDS * NOISE_SAMPLE_RATE;
  const TOTAL_SAMPLES = 2 * MARGIN_SAMPLES + SPEECH_SAMPLES;
  const TOTAL_FRAMES = TOTAL_SAMPLES / FRAME_SAMPLES;
  const MARGIN_FRAMES = MARGIN_SAMPLES / FRAME_SAMPLES;
  const SPEECH_FIRST = MARGIN_FRAMES;
  const SPEECH_LAST = MARGIN_FRAMES + SPEECH_SAMPLES / FRAME_SAMPLES;

  function fixture(): { mixed: Int16Array[]; clean: Float32Array; noise: Float32Array } {
    const speech = speechSignal(SPEECH_SAMPLES);
    const noise = noiseSignal(TOTAL_SAMPLES, 0x21487);
    // Use active-speech power so the 8 dB figure is the one a listener would hear.
    let active = 0;
    let activeCount = 0;
    for (const v of speech) {
      if (v !== 0) {
        active += v * v;
        activeCount += 1;
      }
    }
    const speechPower = active / activeCount;
    const gain = Math.sqrt(speechPower / power(noise) / 10 ** (TARGET_SNR_DB / 10));
    const mixedFloat = new Float32Array(TOTAL_SAMPLES);
    for (let i = 0; i < TOTAL_SAMPLES; i++) {
      const s =
        i >= MARGIN_SAMPLES && i < MARGIN_SAMPLES + SPEECH_SAMPLES
          ? (speech[i - MARGIN_SAMPLES] ?? 0)
          : 0;
      mixedFloat[i] = (s + (noise[i] ?? 0) * gain) * 8000;
    }
    const mixed: Int16Array[] = [];
    for (let f = 0; f < TOTAL_FRAMES; f++) {
      mixed.push(toInt16Float(mixedFloat.subarray(f * FRAME_SAMPLES, (f + 1) * FRAME_SAMPLES)));
    }
    return { mixed, clean: speech, noise };
  }

  interface Run {
    passed: boolean[];
    outputs: Int16Array[];
    speechFramesPassed: number;
    noiseFramesPassed: number;
    outputSnrDb: number;
    msPerFrame: number;
  }

  /** Runs a filter over the fixture and measures output SNR from speech vs noise-only frames. */
  function runFilter(filter: SpeechFilter, mixed: Int16Array[]): Run {
    const passed: boolean[] = [];
    const outputs: Int16Array[] = [];
    let speechEnergy = 0;
    let speechFrames = 0;
    let noiseEnergy = 0;
    let noiseFrames = 0;
    let ms = 0;
    for (let f = 0; f < mixed.length; f++) {
      const started = performance.now();
      const frame = mixed[f];
      if (frame === undefined) continue;
      const out = filter.process(frame);
      ms += performance.now() - started;
      passed.push(out.speech);
      outputs.push(out.samples);
      const p = power(out.samples);
      if (f >= SPEECH_FIRST && f < SPEECH_LAST) {
        speechEnergy += p;
        speechFrames += 1;
      } else {
        noiseEnergy += p;
        noiseFrames += 1;
      }
    }
    const noisePower = noiseEnergy / noiseFrames;
    const signalPlusNoise = speechEnergy / speechFrames;
    // The speech frames carry talker plus the same residual bed the margins measure.
    const signalPower = Math.max(signalPlusNoise - noisePower, 1e-9);
    return {
      passed,
      outputs,
      speechFramesPassed: passed.slice(SPEECH_FIRST, SPEECH_LAST).filter(Boolean).length,
      noiseFramesPassed: passed
        .filter((_, f) => f < SPEECH_FIRST || f >= SPEECH_LAST)
        .filter(Boolean).length,
      outputSnrDb: 10 * Math.log10(signalPower / Math.max(noisePower, 1e-9)),
      msPerFrame: ms / mixed.length,
    };
  }

  it("keeps speech and drops the bed where the gate alone passes it", async () => {
    const engine = await loadRnnoise(silentLogger);
    if (!engine) throw new Error("RNNoise did not load");
    const { mixed } = fixture();
    // Hangover off so the comparison is exactly per-frame.
    const gateOnly = runFilter(new SpeechFilter(options({ hangoverMs: 0 })), mixed);
    const denoised = runFilter(
      new SpeechFilter(options({ hangoverMs: 0 }), new RnnoiseFilter(engine)),
      mixed,
    );

    // The fixture really is an 8 dB SNR mixture: noise-only frames sit well above the 500
    // threshold, so the energy gate cannot tell the bed from the talker.
    expect(gateOnly.noiseFramesPassed).toBeGreaterThan(MARGIN_FRAMES);
    expect(gateOnly.outputSnrDb).toBeLessThan(TARGET_SNR_DB + 2);

    // RNNoise retains the talker...
    expect(denoised.speechFramesPassed).toBeGreaterThanOrEqual(
      Math.floor((SPEECH_LAST - SPEECH_FIRST) * 0.9),
    );
    // ...drops the noise-only head and tail so no STT request is made from them...
    // Even the few noise frames whose VAD briefly opens carry denoised audio the pipeline trims
    // away, so a noise-only utterance still produces no non-silent segment to upload.
    const noiseOnly = new Int16Array(MARGIN_FRAMES * 2 * FRAME_SAMPLES);
    let at = 0;
    for (let f = 0; f < TOTAL_FRAMES; f++) {
      if (f < SPEECH_FIRST || f >= SPEECH_LAST) {
        noiseOnly.set(denoised.outputs[f] ?? new Int16Array(FRAME_SAMPLES), at);
        at += FRAME_SAMPLES;
      }
    }
    expect(frameRms(noiseOnly)).toBeLessThan(500);
    expect(trimSilence(noiseOnly, 500).samples).toHaveLength(0);
    // ...and raises the output SNR by a large margin over the gate.
    expect(denoised.outputSnrDb).toBeGreaterThan(gateOnly.outputSnrDb + 8);

    console.log(
      `8 dB SNR fixture: gate ${gateOnly.outputSnrDb.toFixed(1)} dB ` +
        `(${gateOnly.noiseFramesPassed} noise frames passed, ` +
        `${gateOnly.msPerFrame.toFixed(3)} ms/frame); ` +
        `rnnoise ${denoised.outputSnrDb.toFixed(1)} dB ` +
        `(${denoised.noiseFramesPassed} noise frames passed, ` +
        `${denoised.speechFramesPassed}/${SPEECH_LAST - SPEECH_FIRST} speech frames kept, ` +
        `${denoised.msPerFrame.toFixed(3)} ms/frame)`,
    );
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
    stats.setDenoiser(true);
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
      denoiser: true,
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
