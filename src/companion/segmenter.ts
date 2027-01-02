/**
 * Energy-based speech segmentation for the desktop companion's audio channels. The companion sends
 * 16 kHz mono s16le PCM; each channel is cut into utterances at silences so each one can be sent
 * to the shared Whisper service as one WAV file, the same unit Discord audio is transcribed in.
 *
 * A frame is speech when its RMS level reaches `threshold` (on the int16 scale). An utterance
 * starts at the first speech frame, ends once `silenceMs` of non-speech frames follow it (the
 * trailing silence is kept, it helps Whisper end the sentence), and is cut at `maxSegmentMs` so a
 * monologue still produces segments while it goes on. Utterances with less than `minSpeechMs` of
 * speech frames are dropped as noise: the drop is reported through `onDrop`, so it stays visible
 * (a gate tuned above the speaker's level otherwise eats whole utterances with no other signal
 * moving).
 *
 * `peek` shows the utterance still open, so the adapter can start transcribing it as soon as a
 * short silence follows the last speech and reuse that answer if the silence then runs to
 * `silenceMs` with no more speech (adapter.ts, early transcription).
 */

export const COMPANION_SAMPLE_RATE = 16_000;
export const FRAME_MS = 20;
const MS_PER_S = 1000;
export const FRAME_SAMPLES = (COMPANION_SAMPLE_RATE * FRAME_MS) / MS_PER_S;

export interface SegmenterOptions {
  silenceMs: number;
  minSpeechMs: number;
  maxSegmentMs: number;
  threshold: number;
  /** Called once for every utterance dropped as noise (speech below `minSpeechMs`). */
  onDrop?: (drop: VadDrop) => void;
}

/** An utterance the energy gate discarded as noise, and how much of it was speech. */
export interface VadDrop {
  /** Milliseconds of audio the utterance spanned, trailing silence included. */
  durationMs: number;
  /** Milliseconds of speech frames it held. */
  speechMs: number;
}

export interface Utterance {
  samples: Int16Array;
  /** Milliseconds from the first sample this channel received. */
  startMs: number;
  endMs: number;
  /** Where the last speech frame ended, on the same clock. */
  speechEndMs: number;
}

/** The utterance still open: its audio so far and how long it has been quiet. */
export interface OpenUtterance extends Utterance {
  speechMs: number;
  trailingSilenceMs: number;
}

/**
 * The open utterance with digital silence added until it is followed by the full `silenceMs`, the
 * clip the utterance would be sent as once it ended. Whisper given a clip that stops right after
 * the last word tends to invent a continuation.
 */
export function padToEnd(open: OpenUtterance, silenceMs: number): Int16Array {
  const missingMs = silenceMs - open.trailingSilenceMs;
  if (missingMs <= 0) {
    return open.samples;
  }
  const pad = Math.round((missingMs * COMPANION_SAMPLE_RATE) / MS_PER_S);
  const out = new Int16Array(open.samples.length + pad);
  out.set(open.samples);
  return out;
}

function samplesToMs(n: number): number {
  return (n / COMPANION_SAMPLE_RATE) * MS_PER_S;
}

/** Root mean square of one frame, on the int16 scale. */
export function rms(frame: Int16Array): number {
  if (frame.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const s of frame) {
    sum += s * s;
  }
  return Math.sqrt(sum / frame.length);
}

export class Segmenter {
  /** Samples received so far, the clock every utterance's start and end are measured on. */
  private received = 0;
  /** Samples not yet forming a whole frame. */
  private pending: Int16Array = new Int16Array(0);
  private frames: Int16Array[] = [];
  private startSample = 0;
  private speechEndSample = 0;
  private speechMs = 0;
  private silentMs = 0;

  constructor(private readonly opts: SegmenterOptions) {}

  private get open(): boolean {
    return this.frames.length > 0;
  }

  /** Feeds PCM and returns every utterance it completed, oldest first. */
  push(pcm: Int16Array): Utterance[] {
    const joined = new Int16Array(this.pending.length + pcm.length);
    joined.set(this.pending);
    joined.set(pcm, this.pending.length);
    const done: Utterance[] = [];
    let at = 0;
    for (; at + FRAME_SAMPLES <= joined.length; at += FRAME_SAMPLES) {
      const frame = joined.slice(at, at + FRAME_SAMPLES);
      const frameStart = this.received;
      this.received += FRAME_SAMPLES;
      const speech = rms(frame) >= this.opts.threshold;
      if (!this.open) {
        if (!speech) {
          continue;
        }
        this.startSample = frameStart;
        this.speechMs = 0;
        this.silentMs = 0;
      }
      this.frames.push(frame);
      if (speech) {
        this.speechMs += FRAME_MS;
        this.silentMs = 0;
        this.speechEndSample = frameStart + FRAME_SAMPLES;
      } else {
        this.silentMs += FRAME_MS;
      }
      const lengthMs = this.frames.length * FRAME_MS;
      if (this.silentMs >= this.opts.silenceMs || lengthMs >= this.opts.maxSegmentMs) {
        const u = this.close();
        if (u) {
          done.push(u);
        }
      }
    }
    this.pending = joined.slice(at);
    return done;
  }

  /** Milliseconds of audio received so far. */
  get receivedMs(): number {
    return samplesToMs(this.received);
  }

  /** The open utterance as it stands, or undefined between utterances. Closes nothing. */
  peek(): OpenUtterance | undefined {
    if (!this.open) {
      return undefined;
    }
    return {
      ...this.build(this.frames),
      speechMs: this.speechMs,
      trailingSilenceMs: this.silentMs,
    };
  }

  private build(frames: Int16Array[]): Utterance {
    const samples = new Int16Array(frames.length * FRAME_SAMPLES);
    frames.forEach((f, i) => samples.set(f, i * FRAME_SAMPLES));
    const startMs = samplesToMs(this.startSample);
    return {
      samples,
      startMs,
      endMs: startMs + samplesToMs(samples.length),
      speechEndMs: samplesToMs(this.speechEndSample),
    };
  }

  /** Ends the open utterance, if any (the channel stopped or the meeting ended). */
  flush(): Utterance | undefined {
    return this.open ? this.close() : undefined;
  }

  private close(): Utterance | undefined {
    const speechMs = this.speechMs;
    const durationMs = this.frames.length * FRAME_MS;
    const u = this.build(this.frames);
    this.frames = [];
    this.speechMs = 0;
    this.silentMs = 0;
    if (speechMs < this.opts.minSpeechMs) {
      this.opts.onDrop?.({ durationMs, speechMs });
      return undefined;
    }
    return u;
  }
}
