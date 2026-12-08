// Minimal RIFF/WAVE reader for request bodies: 16-bit PCM or 32-bit float, any rate, mono or
// multi-channel (averaged to mono). Quorum sends 16 kHz mono s16le.

export class WavError extends Error {}

export function parseWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (
    b.length < 12 ||
    b.toString("ascii", 0, 4) !== "RIFF" ||
    b.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new WavError("not a RIFF/WAVE file");
  }
  let fmt;
  let data;
  let off = 12;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    const end = Math.min(b.length, body + size);
    if (id === "fmt ") {
      if (end - body < 16) {
        throw new WavError("short fmt chunk");
      }
      fmt = {
        format: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        sampleRate: b.readUInt32LE(body + 4),
        bits: b.readUInt16LE(body + 14),
      };
      if (fmt.format === 0xfffe && end - body >= 26) {
        // WAVE_FORMAT_EXTENSIBLE: the sub-format GUID starts with the real format tag.
        fmt.format = b.readUInt16LE(body + 24);
      }
    } else if (id === "data") {
      data = b.subarray(body, end);
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) {
    throw new WavError("missing fmt or data chunk");
  }
  const { format, channels, sampleRate, bits } = fmt;
  if (channels < 1 || sampleRate < 1) {
    throw new WavError("bad channel count or sample rate");
  }
  let read;
  let width;
  if (format === 1 && bits === 16) {
    width = 2;
    read = (o) => data.readInt16LE(o) / 32768;
  } else if (format === 3 && bits === 32) {
    width = 4;
    read = (o) => data.readFloatLE(o);
  } else {
    throw new WavError(`unsupported encoding (format ${format}, ${bits} bit)`);
  }
  const frames = Math.floor(data.length / (width * channels));
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let s = 0;
    for (let c = 0; c < channels; c++) {
      s += read((i * channels + c) * width);
    }
    samples[i] = s / channels;
  }
  return { samples, sampleRate };
}

/** 16-bit PCM mono WAV, for tests and clients. */
export function encodeWav(samples, sampleRate) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) =>
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2),
  );
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
