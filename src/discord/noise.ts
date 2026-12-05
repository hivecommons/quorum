import type { Logger } from "../log.js";

/**
 * Noise handling for Discord voice receive, before any audio reaches Whisper.
 *
 * Discord hands us every 20 ms Opus frame a speaker transmits, whether or not a person is
 * talking. A television, a fan or room noise therefore becomes audio Whisper happily transcribes,
 * and the false segment looks like speech to the rest of quorum. Two defenses, both on the
 * 16 kHz mono stream:
 *
 * - `rnnoise` (the default): RNNoise denoises each frame first, then the speech gate below runs
 *   on the denoised audio, and RNNoise's own voice-activity score can also open the gate. The
 *   gate alone cannot carry a noisy room: a noise floor above its RMS threshold passes straight
 *   through. RNNoise comes from `@shiguredo/rnnoise-wasm`, which embeds its WASM build in its
 *   JavaScript and is inlined into quorum's single-file bundle (about 4.8 MB). If it fails to
 *   load, this mode logs once and falls back to the gate.
 * - `gate`: a frame-energy speech gate with hangover, the cheap mode. A frame below the RMS
 *   threshold keeps the speaker's gate closed; the first frame above it opens the gate and the
 *   following `hangoverMs` are kept, so word tails and short pauses survive. Closed frames are
 *   replaced with silence of the same length, which keeps the utterance timeline exact and lets
 *   the existing `trimSilence` turn a noise-only utterance into nothing, so nothing is uploaded.
 *
 * The gate is pure JavaScript at a few operations per sample.
 *
 * `off` passes frames through untouched.
 */

/*! RNNoise (https://github.com/xiph/rnnoise), inlined through @shiguredo/rnnoise-wasm.

Copyright (c) 2007-2017, 2024 Jean-Marc Valin
Copyright (c) 2023 Amazon
Copyright (c) 2017, Mozilla
Copyright (c) 2005-2017, Xiph.Org Foundation
Copyright (c) 2003-2004, Mark Borgerding

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

- Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.

- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

- Neither the name of the Xiph.Org Foundation nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE FOUNDATION
OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

export type NoiseSuppressionMode = "gate" | "rnnoise" | "off";

/** 16 kHz mono frame length Discord/`toMono16k` produces for one 20 ms packet. */
export const FRAME_MS = 20;
export const NOISE_SAMPLE_RATE = 16_000;

/** Everything the filter needs, copied from Config when a speaker stream opens. */
export interface NoiseOptions {
  mode: NoiseSuppressionMode;
  /** Frame RMS (int16 scale) at or above which a frame counts as speech. */
  threshold: number;
  /** How long the gate stays open after the last speech frame. */
  hangoverMs: number;
  /** First-order high-pass cutoff in Hz, 0 to disable; removes DC offset and rumble. */
  highpassHz: number;
  /** Effective threshold is at least `floor * floorRatio`; 0 disables the adaptive floor. */
  floorRatio: number;
}

/** Root mean square of one frame on the int16 scale. */
export function frameRms(samples: Int16Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Energy speech gate with hangover. State is per speaker stream: `isSpeech` is called once per
 * frame, in order.
 */
export class SpeechGate {
  private readonly hangoverFrames: number;
  private readonly floorWindowSize: number;
  private readonly floorWindow: number[] = [];
  private noiseFloor = 0;
  private open = 0;

  constructor(private readonly opts: NoiseOptions) {
    this.hangoverFrames = Math.max(0, Math.round(opts.hangoverMs / FRAME_MS));
    // One second of frames is enough to track a stationary background level.
    this.floorWindowSize = Math.max(1, Math.round(1000 / FRAME_MS));
  }

  /** The current adaptive threshold: the fixed one, or `floorRatio` times the learned floor. */
  get effectiveThreshold(): number {
    if (this.opts.floorRatio <= 0) {
      return this.opts.threshold;
    }
    return Math.max(this.opts.threshold, this.noiseFloor * this.opts.floorRatio);
  }

  /** The learned background floor (0 until a quiet frame is seen). */
  get floor(): number {
    return this.noiseFloor;
  }

  /** Whether this frame counts as speech and should open (or hold open) the gate. */
  isSpeech(samples: Int16Array): boolean {
    const rms = frameRms(samples);
    const speech = rms >= this.effectiveThreshold;
    if (speech) {
      this.open = this.hangoverFrames;
      return true;
    }
    // Learn the background only from frames that are not speech, so a talker cannot raise it.
    this.learnFloor(rms);
    if (this.open > 0) {
      this.open -= 1;
      return true;
    }
    return false;
  }

  private learnFloor(rms: number): void {
    if (this.opts.floorRatio <= 0) {
      return;
    }
    this.floorWindow.push(rms);
    if (this.floorWindow.length > this.floorWindowSize) {
      this.floorWindow.shift();
    }
    this.noiseFloor = Math.min(...this.floorWindow);
  }
}

/**
 * First-order high-pass (RC), useful against DC offset and low-frequency rumble. State carries
 * across frames so there is no per-frame discontinuity.
 */
export class HighPass {
  private readonly alpha: number;
  private prevIn = 0;
  private prevOut = 0;

  constructor(cutoffHz: number, sampleRate = NOISE_SAMPLE_RATE) {
    const rc = 1 / (2 * Math.PI * cutoffHz);
    const dt = 1 / sampleRate;
    this.alpha = rc / (rc + dt);
  }

  process(samples: Int16Array): Int16Array {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i] ?? 0;
      const y = this.alpha * (this.prevOut + x - this.prevIn);
      this.prevIn = x;
      this.prevOut = y;
      out[i] = clamp16(Math.round(y));
    }
    return out;
  }
}

function clamp16(v: number): number {
  return v > 32_767 ? 32_767 : v < -32_768 ? -32_768 : v;
}

/** The slice of an RNNoise denoise state the filter uses. */
export interface DenoiseStateLike {
  processFrame(frame: Float32Array): number;
  destroy?(): void;
}

/** A loaded RNNoise engine; `create` makes one stateful stream processor. */
export interface DenoiseFactory {
  /** Samples per `processFrame` call at RNNoise's native 48 kHz. */
  frameSize: number;
  create(): DenoiseStateLike;
}

/** The slice of `@shiguredo/rnnoise-wasm` quorum uses. */
export interface RnnoiseModule {
  Rnnoise: {
    load(): Promise<{ frameSize: number; createDenoiseState(): DenoiseStateLike }>;
  };
}

/** The bundled RNNoise module. A literal specifier, so esbuild inlines it into quorum.mjs. */
export const importRnnoise = (): Promise<RnnoiseModule> => import("@shiguredo/rnnoise-wasm");

/**
 * The published RNNoise build is Emscripten's web target: its loader throws "not compiled for
 * this environment" unless `window` or `WorkerGlobalScope` exists. Everything else it needs (the
 * WASM embedded as base64, `WebAssembly`, `TextDecoder`) is in Node, so `WorkerGlobalScope` is
 * defined for the synchronous start of `load`, where that check runs, and removed right after.
 */
export function asWebTarget<T>(start: () => T): T {
  const g = globalThis as { WorkerGlobalScope?: unknown };
  if (g.WorkerGlobalScope !== undefined) {
    return start();
  }
  g.WorkerGlobalScope = {};
  try {
    return start();
  } finally {
    delete g.WorkerGlobalScope;
  }
}

/**
 * Loads the bundled RNNoise engine. Returns undefined (and warns once) when it cannot load, so
 * `QUORUM_NOISE_SUPPRESSION=rnnoise` degrades to the energy gate instead of failing the meeting.
 */
export async function loadRnnoise(
  log: Logger,
  importModule: () => Promise<RnnoiseModule> = importRnnoise,
): Promise<DenoiseFactory | undefined> {
  try {
    const mod = await importModule();
    const engine = await asWebTarget(() => mod.Rnnoise.load());
    log.info("discord: RNNoise loaded for receive noise suppression", {
      frame_size: engine.frameSize,
    });
    return { frameSize: engine.frameSize, create: () => engine.createDenoiseState() };
  } catch (err) {
    log.warn("discord: RNNoise failed to load; noise suppression falls back to the energy gate", {
      error: String(err),
    });
    return undefined;
  }
}

/**
 * Applies RNNoise to 16 kHz frames. RNNoise works on 48 kHz/480-sample frames, so each chunk is
 * upsampled x3, processed, and downsampled x3 back; the output has exactly the input's length.
 */
export class RnnoiseFilter {
  private lastVad = 0;
  private readonly state: DenoiseStateLike;

  constructor(private readonly factory: DenoiseFactory) {
    this.state = factory.create();
  }

  /** RNNoise's own speech probability for the last frame, 0..1. */
  get vad(): number {
    return this.lastVad;
  }

  process(samples: Int16Array): Int16Array {
    if (samples.length === 0) {
      return new Int16Array(0);
    }
    const up = upsample3(samples);
    const out = new Float32Array(up.length);
    let vad = 0;
    for (let at = 0; at < up.length; at += this.factory.frameSize) {
      const frame = new Float32Array(this.factory.frameSize);
      const take = Math.min(this.factory.frameSize, up.length - at);
      frame.set(up.subarray(at, at + take));
      vad = Math.max(vad, this.state.processFrame(frame));
      out.set(frame.subarray(0, take), at);
    }
    this.lastVad = vad;
    return downsample3(out, samples.length);
  }

  destroy(): void {
    this.state.destroy?.();
  }
}

/** 16 kHz to 48 kHz by linear interpolation, the inverse of the decimation in audio.ts. */
function upsample3(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length * 3);
  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i] ?? 0;
    const next = i + 1 < samples.length ? (samples[i + 1] ?? 0) : cur;
    for (let k = 0; k < 3; k++) {
      out[i * 3 + k] = cur + ((next - cur) * k) / 3;
    }
  }
  return out;
}

/** 48 kHz back to 16 kHz, averaging each block of three the way `toMono16k` does. */
function downsample3(samples: Float32Array, length: number): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const at = i * 3;
    const a = samples[at] ?? 0;
    const b = samples[at + 1] ?? 0;
    const c = samples[at + 2] ?? 0;
    out[i] = clamp16(Math.round((a + b + c) / 3));
  }
  return out;
}

/** What one frame looked like on the way through the filter. */
export interface FilteredFrame {
  /** Samples to append to the utterance: filtered when speech, silence when not. */
  samples: Int16Array;
  /** Whether the gate let this frame through. */
  speech: boolean;
}

/** Result of a filter run for one frame, plus the frame's original RMS. */
export interface ProcessedFrame extends FilteredFrame {
  rms: number;
}

/**
 * Per-speaker receive filter: optional high-pass, optional RNNoise, then the speech gate. Closed
 * frames are returned as silence of the same length so the utterance's timeline stays exact.
 */
export class SpeechFilter {
  readonly stats = new NoiseStats();
  private readonly gate: SpeechGate | undefined;
  private readonly highPass: HighPass | undefined;
  private denoiser: RnnoiseFilter | undefined;

  constructor(
    private readonly opts: NoiseOptions,
    denoiser?: RnnoiseFilter,
    private readonly onDenoiserError?: (err: unknown) => void,
  ) {
    if (opts.mode !== "off") {
      this.gate = new SpeechGate(opts);
      this.highPass = opts.highpassHz > 0 ? new HighPass(opts.highpassHz) : undefined;
      this.denoiser = denoiser;
      this.stats.setDenoiser(this.denoiser !== undefined);
    }
  }

  process(samples: Int16Array): ProcessedFrame {
    const rms = frameRms(samples);
    if (!this.gate) {
      this.stats.record(true, samples.length);
      return { samples, speech: true, rms };
    }
    let filtered = samples;
    if (this.highPass) {
      filtered = this.highPass.process(filtered);
    }
    if (this.denoiser) {
      try {
        filtered = this.denoiser.process(filtered);
      } catch (err) {
        // A broken engine must not drop the speaker's audio: the gate carries on alone.
        this.dropDenoiser();
        this.onDenoiserError?.(err);
      }
    }
    const speech =
      this.gate.isSpeech(filtered) || (this.denoiser !== undefined && this.denoiser.vad >= 0.5);
    this.stats.record(speech, samples.length);
    return {
      samples: speech ? filtered : new Int16Array(samples.length),
      speech,
      rms,
    };
  }

  destroy(): void {
    this.denoiser?.destroy();
  }

  private dropDenoiser(): void {
    const broken = this.denoiser;
    this.denoiser = undefined;
    this.stats.setDenoiser(false);
    try {
      broken?.destroy();
    } catch {
      // the engine already failed; the caller reports the original error
    }
  }
}

/** Window counters for one speaker stream. */
export class NoiseStats {
  private framesReceived = 0;
  private framesPassed = 0;
  private framesDropped = 0;
  private droppedSamples = 0;
  private lastLogMs = 0;
  /** Whether RNNoise is active on this speaker's stream (it can drop to the gate at runtime). */
  private denoiser = false;

  /** Records that RNNoise was enabled (or disabled after a failure) for this stream. */
  setDenoiser(on: boolean): void {
    this.denoiser = on;
  }

  record(passed: boolean, samples: number): void {
    this.framesReceived += 1;
    if (passed) {
      this.framesPassed += 1;
    } else {
      this.framesDropped += 1;
      this.droppedSamples += samples;
    }
  }

  snapshot(): {
    framesReceived: number;
    framesPassed: number;
    framesDropped: number;
    droppedMs: number;
    denoiser: boolean;
  } {
    return {
      framesReceived: this.framesReceived,
      framesPassed: this.framesPassed,
      framesDropped: this.framesDropped,
      droppedMs: (this.droppedSamples / NOISE_SAMPLE_RATE) * 1000,
      denoiser: this.denoiser,
    };
  }

  /**
   * Logs this window's counters at most once per `intervalMs` for a speaker. `intervalMs` 0
   * disables periodic logging. The log is bounded to one line per speaker per interval.
   */
  maybeLog(log: Logger, speaker: string, nowMs: number, intervalMs: number): void {
    if (intervalMs <= 0 || this.framesReceived === 0) {
      return;
    }
    if (nowMs - this.lastLogMs < intervalMs) {
      return;
    }
    this.lastLogMs = nowMs;
    this.log(log, "info", speaker, "discord: noise gate counters");
    this.resetWindow();
  }

  /**
   * A final line for a stream that is closing, if it carried any audio. Debug level: this can
   * happen once per utterance, so it must not add a line per utterance to the normal log.
   */
  logFinal(log: Logger, speaker: string): void {
    if (this.framesReceived === 0) {
      return;
    }
    this.log(log, "debug", speaker, "discord: noise gate counters (final)");
    this.resetWindow();
  }

  private log(log: Logger, level: "info" | "debug", speaker: string, msg: string): void {
    const s = this.snapshot();
    log[level](msg, {
      speaker,
      frames_received: s.framesReceived,
      frames_passed: s.framesPassed,
      frames_dropped: s.framesDropped,
      dropped_ms: Math.round(s.droppedMs),
      denoiser: s.denoiser,
    });
  }

  private resetWindow(): void {
    this.framesReceived = 0;
    this.framesPassed = 0;
    this.framesDropped = 0;
    this.droppedSamples = 0;
  }
}
