/**
 * PCM helpers for Discord voice. Receive: Discord sends 48 kHz stereo Opus; Whisper wants 16 kHz
 * mono, so decoded frames are downmixed and decimated by 3, then wrapped as a 16-bit PCM WAV file.
 * Send: Kokoro answers 24 kHz mono, which is upsampled by 2 to 48 kHz stereo and cut into 20 ms
 * frames for the Opus encoder.
 */

export const DISCORD_SAMPLE_RATE = 48_000;
export const DISCORD_CHANNELS = 2;
export const STT_SAMPLE_RATE = 16_000;
const DECIMATION = DISCORD_SAMPLE_RATE / STT_SAMPLE_RATE;
const BYTES_PER_SAMPLE = 2;
const WAV_HEADER_BYTES = 44;
const MS_PER_S = 1000;
export const TTS_SAMPLE_RATE = 24_000;
const UPSAMPLING = DISCORD_SAMPLE_RATE / TTS_SAMPLE_RATE;
/** Discord plays 20 ms Opus frames: 960 samples per channel at 48 kHz. */
export const OPUS_FRAME_MS = 20;
export const OPUS_FRAME_SAMPLES = (DISCORD_SAMPLE_RATE * OPUS_FRAME_MS) / MS_PER_S;
export const OPUS_FRAME_BYTES = OPUS_FRAME_SAMPLES * DISCORD_CHANNELS * BYTES_PER_SAMPLE;
/** Bytes of 48 kHz stereo s16le per second of playback. */
export const PLAYBACK_BYTES_PER_S = DISCORD_SAMPLE_RATE * DISCORD_CHANNELS * BYTES_PER_SAMPLE;

/** 48 kHz interleaved stereo s16le to 16 kHz mono, averaging each 3-frame block of both channels. */
export function toMono16k(pcm: Buffer): Int16Array {
  const frames = Math.floor(pcm.length / (BYTES_PER_SAMPLE * DISCORD_CHANNELS));
  const out = new Int16Array(Math.floor(frames / DECIMATION));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let f = 0; f < DECIMATION; f++) {
      const frame = (i * DECIMATION + f) * DISCORD_CHANNELS * BYTES_PER_SAMPLE;
      sum += pcm.readInt16LE(frame) + pcm.readInt16LE(frame + BYTES_PER_SAMPLE);
    }
    out[i] = Math.round(sum / (DECIMATION * DISCORD_CHANNELS));
  }
  return out;
}

/**
 * 24 kHz mono s16le to 48 kHz interleaved stereo s16le. Each input sample is followed by the
 * midpoint to the next one (linear interpolation; the last sample repeats), and every output
 * sample is written to both channels. A trailing odd byte is ignored.
 */
export function upsampleToStereo48k(pcm: Buffer): Buffer {
  const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
  const frameBytes = DISCORD_CHANNELS * BYTES_PER_SAMPLE;
  const out = Buffer.alloc(samples * UPSAMPLING * frameBytes);
  for (let i = 0; i < samples; i++) {
    const cur = pcm.readInt16LE(i * BYTES_PER_SAMPLE);
    const next = i + 1 < samples ? pcm.readInt16LE((i + 1) * BYTES_PER_SAMPLE) : cur;
    for (let k = 0; k < UPSAMPLING; k++) {
      const v = Math.round(cur + ((next - cur) * k) / UPSAMPLING);
      const at = (i * UPSAMPLING + k) * frameBytes;
      out.writeInt16LE(v, at);
      out.writeInt16LE(v, at + BYTES_PER_SAMPLE);
    }
  }
  return out;
}

/** Splits 48 kHz stereo PCM into 20 ms frames, padding the last one with silence. */
export function pcmFrames(pcm: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let at = 0; at < pcm.length; at += OPUS_FRAME_BYTES) {
    const chunk = pcm.subarray(at, at + OPUS_FRAME_BYTES);
    if (chunk.length === OPUS_FRAME_BYTES) {
      frames.push(chunk);
    } else {
      const padded = Buffer.alloc(OPUS_FRAME_BYTES);
      chunk.copy(padded);
      frames.push(padded);
    }
  }
  return frames;
}

export function encodeWav(samples: Int16Array, sampleRate = STT_SAMPLE_RATE): Buffer {
  const dataBytes = samples.length * BYTES_PER_SAMPLE;
  const buf = Buffer.alloc(WAV_HEADER_BYTES + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(WAV_HEADER_BYTES - 8 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * BYTES_PER_SAMPLE, 28);
  buf.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  buf.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i] ?? 0, WAV_HEADER_BYTES + i * BYTES_PER_SAMPLE);
  }
  return buf;
}

/** Accumulates one speaker's 16 kHz samples between silences. */
export class Utterance {
  private chunks: Int16Array[] = [];
  private samples = 0;

  constructor(public startMs: number) {}

  push(chunk: Int16Array): void {
    this.chunks.push(chunk);
    this.samples += chunk.length;
  }

  get durationMs(): number {
    return (this.samples / STT_SAMPLE_RATE) * MS_PER_S;
  }

  /** Returns everything buffered and starts a new utterance right after it. */
  take(): { samples: Int16Array; startMs: number; endMs: number } {
    const out = new Int16Array(this.samples);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    const startMs = this.startMs;
    const endMs = startMs + this.durationMs;
    this.chunks = [];
    this.samples = 0;
    this.startMs = endMs;
    return { samples: out, startMs, endMs };
  }
}

/** Frame length the silence trim measures loudness over. */
const TRIM_FRAME_MS = 20;
/** Audio kept on each side of the speech the trim finds, so word onsets and tails survive. */
export const TRIM_PAD_MS = 200;

/** Root mean square of `samples[from, to)` (the whole array by default) on the int16 scale. */
export function frameRms(samples: Int16Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
}

/**
 * Cuts leading and trailing silence from 16 kHz mono audio: the first and last 20 ms frames at or
 * above `threshold` (RMS, int16 scale) bound the speech, padded by TRIM_PAD_MS each side. Returns
 * the kept samples and how many milliseconds were cut from the start; all-quiet audio comes back
 * empty, so the caller can skip the request entirely.
 */
export function trimSilence(
  samples: Int16Array,
  threshold: number,
): { samples: Int16Array; leadMs: number } {
  const frame = (STT_SAMPLE_RATE * TRIM_FRAME_MS) / MS_PER_S;
  const frames = Math.ceil(samples.length / frame);
  let first = -1;
  let last = -1;
  for (let f = 0; f < frames; f++) {
    if (frameRms(samples, f * frame, Math.min(samples.length, (f + 1) * frame)) >= threshold) {
      if (first < 0) first = f;
      last = f;
    }
  }
  if (first < 0) {
    return { samples: new Int16Array(0), leadMs: 0 };
  }
  const pad = (STT_SAMPLE_RATE * TRIM_PAD_MS) / MS_PER_S;
  const from = Math.max(0, first * frame - pad);
  const to = Math.min(samples.length, (last + 1) * frame + pad);
  return { samples: samples.slice(from, to), leadMs: (from / STT_SAMPLE_RATE) * MS_PER_S };
}

/** Joins sample runs end to end. */
export function concatSamples(parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Duration of 16 kHz mono samples in milliseconds. */
export function samplesMs(samples: Int16Array): number {
  return (samples.length / STT_SAMPLE_RATE) * MS_PER_S;
}
