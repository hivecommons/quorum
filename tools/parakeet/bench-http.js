#!/usr/bin/env node
// Send every fixture clip through quorum's own transcription client (dist/lib/transcribe.js,
// from `npm run build` at the repository root) to a running server, and time each round trip.
// Shows the server-side variant needs no quorum change, and measures what it adds to "end of
// speech to final segment" after quorum's silence window.
//
// Usage: node bench-http.js --url http://127.0.0.1:8000 [--fixture ./fixture]
//                           [--condition clean] [--token ...]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readWave } from "./src/engines.js";
import { quantile, wordErrorRate } from "./src/text.js";
import { encodeWav } from "./src/wav.js";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8000" },
    fixture: { type: "string", default: "./fixture" },
    condition: { type: "string", default: "clean" },
    token: { type: "string" },
    dist: { type: "string", default: "../../dist/lib/transcribe.js" },
  },
});

const { Transcriber } = await import(new URL(values.dist, import.meta.url).href);
const { DEFAULT_TRANSCRIBE_HOTWORDS } = await import(
  new URL(values.dist.replace("transcribe.js", "config.js"), import.meta.url).href
);
const t = new Transcriber({
  url: values.url,
  token: () => values.token,
  language: "en",
  timeoutMs: 30000,
  hotwords: DEFAULT_TRANSCRIBE_HOTWORDS.split(",").map((s) => s.trim()),
});

const manifest = JSON.parse(readFileSync(join(values.fixture, "manifest.json"), "utf8"));
const items = manifest.items.filter((i) => i.condition === values.condition);
const ms = [];
const pairs = [];
for (const item of items) {
  const w = readWave(join(values.fixture, item.file));
  const wav = encodeWav(w.samples, w.sampleRate);
  const t0 = performance.now();
  const text = await t.transcribe(wav, { hints: ["Betty"] });
  ms.push(performance.now() - t0);
  pairs.push({ ref: item.text, hyp: text });
}
console.log(
  JSON.stringify({
    url: values.url,
    condition: values.condition,
    n: items.length,
    roundTripMsP50: Math.round(quantile(ms, 0.5)),
    roundTripMsP95: Math.round(quantile(ms, 0.95)),
    wer: +wordErrorRate(pairs).toFixed(3),
  }),
);
