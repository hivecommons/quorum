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
