#!/usr/bin/env node
// Build the synthetic Spike B fixture: every line in src/phrases.js spoken by Kokoro v0.19
// (rotating four voices), resampled to 16 kHz, in four conditions:
//
//   clean    the TTS output with 300 ms of silence either side
//   noisy    pink noise at 5 dB SNR (a loud room)
//   soft     speech at about -38 dBFS RMS over a noise floor at 15 dB SNR (a quiet speaker)
//   laptop   300-3400 Hz band, a small-room echo and pink noise at 15 dB SNR (laptop speakers
//            picked up by a laptop microphone)
//
// Usage: node make-fixture.js [--models ./models] [--out ./fixture] [--limit N]
// --limit N speaks only the first N lines (4 clips each): CI's smoke test.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SAMPLE_RATE, sherpa, writeWave } from "./src/engines.js";
import {
  echo,
  highPass,
  limit,
  lowPass,
  mixAtSnr,
  pad,
  pinkNoise,
  prng,
  resample,
  scaleTo,
} from "./src/dsp.js";
import { PHRASES, VOICES } from "./src/phrases.js";

const { values } = parseArgs({
  options: {
    models: { type: "string", default: "./models" },
    out: { type: "string", default: "./fixture" },
    threads: { type: "string", default: "4" },
    limit: { type: "string", default: String(PHRASES.length) },
  },
});

const kokoro = join(values.models, "kokoro-en-v0_19");
const tts = new sherpa.OfflineTts({
  model: {
    kokoro: {
      model: join(kokoro, "model.onnx"),
      voices: join(kokoro, "voices.bin"),
      tokens: join(kokoro, "tokens.txt"),
      dataDir: join(kokoro, "espeak-ng-data"),
    },
    numThreads: Number(values.threads),
    provider: "cpu",
    debug: 0,
  },
  maxNumSentences: 1,
});

const CONDITIONS = {
  clean: (x) => x,
  noisy: (x, r) => mixAtSnr(x, pinkNoise(x.length, r), 5),
  soft: (x, r) => mixAtSnr(scaleTo(x, 0.0126), pinkNoise(x.length, r), 15),
  laptop: (x, r) => {
    const band = lowPass(highPass(x, SAMPLE_RATE, 300), SAMPLE_RATE, 3400);
    const room = echo(band, SAMPLE_RATE, [
      [30, 0.5],
      [70, 0.3],
      [130, 0.15],
    ]);
    return mixAtSnr(room, pinkNoise(x.length, r), 15);
  },
};

const manifest = { sampleRate: SAMPLE_RATE, tts: "kokoro-en-v0_19", items: [] };
for (const c of Object.keys(CONDITIONS)) {
  mkdirSync(join(values.out, c), { recursive: true });
}

PHRASES.slice(0, Number(values.limit)).forEach((p, i) => {
  const voice = VOICES[i % VOICES.length];
  const audio = tts.generate({ text: p.text, sid: voice.sid, speed: 1.0 });
  if (!audio.samples?.length) throw new Error(`Kokoro produced no audio for: ${p.text}`);
  const speech = pad(resample(audio.samples, audio.sampleRate, SAMPLE_RATE), SAMPLE_RATE, 300, 300);
  const id = `p${String(i).padStart(2, "0")}`;
  for (const [c, fn] of Object.entries(CONDITIONS)) {
    const r = prng(1000 + i);
    const file = join(c, `${id}.wav`);
    writeWave(join(values.out, file), limit(fn(speech, r)));
    manifest.items.push({
      id,
      condition: c,
      file,
      voice: voice.name,
      seconds: speech.length / SAMPLE_RATE,
      text: p.text,
      hotwords: p.hotwords,
      addressed: p.addressed,
    });
  }
  process.stderr.write(`${id} ${voice.name} ${(speech.length / SAMPLE_RATE).toFixed(2)} s\n`);
});

writeFileSync(join(values.out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`wrote ${manifest.items.length} clips to ${values.out}`);
