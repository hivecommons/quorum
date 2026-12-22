#!/usr/bin/env node
// Send every fixture clip through quorum's own transcription client (dist/lib/transcribe.js,
// from `npm run build` at the repository root) to a running server, and time each round trip.
// Shows the server-side variant needs no quorum change, and measures what it adds to "end of
// speech to final segment" after quorum's silence window.
//
// Pointed at the deployed realtime tier (https://stt-gw.hivecommons.dev) this is the adoption
// decision's first step (see README, "Bench against the deployed tier"): the fixture against the
// production faster-whisper base.en, with the production prompt and hotwords quorum's Transcriber
// sends. The client sends the same multipart request a meeting does, so only the server differs.
//
// Usage: node bench-http.js --url http://127.0.0.1:8000 [--fixture ./fixture]
//                           [--condition clean|all] [--token ...]
// `--token` defaults to $TRANSCRIPTION_SERVICE_TOKEN (the deployed tier's X-API-Key).
// `--condition all` benches every condition in the fixture plus an "all" row, and prints the
// scorecard's accuracy columns (WER, hotword recall, "Betty" on addressed lines) per condition.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readWave } from "./src/engines.js";
import { summarizeCondition } from "./src/summary.js";
import { quantile } from "./src/text.js";
import { encodeWav } from "./src/wav.js";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8000" },
    fixture: { type: "string", default: "./fixture" },
    condition: { type: "string", default: "clean" },
    token: { type: "string", default: process.env.TRANSCRIPTION_SERVICE_TOKEN },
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
const all = values.condition === "all";
const selected = all
  ? manifest.items
  : manifest.items.filter((i) => i.condition === values.condition);
const results = [];
for (const item of selected) {
  const w = readWave(join(values.fixture, item.file));
  const wav = encodeWav(w.samples, w.sampleRate);
  const t0 = performance.now();
  const text = await t.transcribe(wav, { hints: ["Betty"] });
  results.push({ ...item, hyp: text, ms: performance.now() - t0 });
}

const names = all ? [...new Set(selected.map((i) => i.condition)), "all"] : [values.condition];
const rows = names.map((c) => {
  const sel = c === "all" ? results : results.filter((i) => i.condition === c);
  const ms = sel.map((i) => i.ms);
  return {
    condition: c,
    ...summarizeCondition(
      sel.map((i) => ({ ref: i.text, hyp: i.hyp, hotwords: i.hotwords, addressed: i.addressed })),
    ),
    roundTripMsP50: Math.round(quantile(ms, 0.5)),
    roundTripMsP95: Math.round(quantile(ms, 0.95)),
  };
});
console.log(
  JSON.stringify(
    all ? { url: values.url, fixture: values.fixture, rows } : { url: values.url, ...rows[0] },
  ),
);
