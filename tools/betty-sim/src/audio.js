/**
 * PCM helpers for sending scripted speech to Discord.
 *
 * Copied from quorum's src/audio.ts (Apache-2.0, same repository) rather than imported: this tool
 * is standalone with its own package.json and must not depend on quorum's build output or src/
 * layout. Only the send path is kept. Kokoro answers 24 kHz mono s16le; Discord wants 48 kHz
 * interleaved stereo cut into 20 ms (960-sample) Opus frames.
 */

export const DISCORD_SAMPLE_RATE = 48_000;
export const DISCORD_CHANNELS = 2;
const BYTES_PER_SAMPLE = 2;
const MS_PER_S = 1000;
export const TTS_SAMPLE_RATE = 24_000;
const UPSAMPLING = DISCORD_SAMPLE_RATE / TTS_SAMPLE_RATE;
/** Discord plays 20 ms Opus frames: 960 samples per channel at 48 kHz. */
export const OPUS_FRAME_MS = 20;
export const OPUS_FRAME_SAMPLES = (DISCORD_SAMPLE_RATE * OPUS_FRAME_MS) / MS_PER_S;
export const OPUS_FRAME_BYTES = OPUS_FRAME_SAMPLES * DISCORD_CHANNELS * BYTES_PER_SAMPLE;
/** Bytes of 48 kHz stereo s16le per second of playback. */
export const PLAYBACK_BYTES_PER_S = DISCORD_SAMPLE_RATE * DISCORD_CHANNELS * BYTES_PER_SAMPLE;

/**
 * 24 kHz mono s16le to 48 kHz interleaved stereo s16le. Each input sample is followed by the
 * midpoint to the next one (linear interpolation; the last sample repeats), and every output
 * sample is written to both channels. A trailing odd byte is ignored.
 */
export function upsampleToStereo48k(pcm) {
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
export function pcmFrames(pcm) {
  const frames = [];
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

const INT16_MAX = 32_767;
const INT16_MIN = -32_768;

/** Deterministic 32-bit PRNG (mulberry32) so a noisy run is reproducible from its seed. */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Root-mean-square of mono s16le PCM; 0 for an empty or silent clip. */
export function pcmRms(pcm) {
  const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = pcm.readInt16LE(i * BYTES_PER_SAMPLE);
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

/**
 * Mixes a white-noise bed into mono s16le PCM at `snrDb` relative to the clip's RMS, the noisy-room
 * fixture the RNNoise receive path is measured against (hivecommons/hive#21487). Noise is uniform,
 * scaled so its RMS is `rms(clip) / 10^(snrDb / 20)`, and drawn from a seeded PRNG, so the same
 * clip, SNR and seed always give the same audio. A silent clip is returned unchanged. Sums are
 * clamped to the s16 range.
 */
export function mixWhiteNoise(pcm, snrDb, seed = 1) {
  const signalRms = pcmRms(pcm);
  const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE);
  const out = Buffer.alloc(samples * BYTES_PER_SAMPLE);
  pcm.copy(out, 0, 0, out.length);
  if (signalRms === 0) return out;
  // A uniform draw on [-a, a] has RMS a / sqrt(3).
  const amplitude = (signalRms / 10 ** (snrDb / 20)) * Math.sqrt(3);
  const next = mulberry32(seed);
  for (let i = 0; i < samples; i++) {
    const at = i * BYTES_PER_SAMPLE;
    const noisy = out.readInt16LE(at) + Math.round((next() * 2 - 1) * amplitude);
    out.writeInt16LE(Math.max(INT16_MIN, Math.min(INT16_MAX, noisy)), at);
  }
  return out;
}
