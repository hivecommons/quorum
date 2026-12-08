#!/usr/bin/env node
// Score transcription engines on a fixture built by make-fixture.js (or any directory with the
// same manifest.json shape): word error rate, hotword recall, decode latency, real-time factor,
// CPU time, model load time and peak memory. Each engine runs in its own child process so the
// memory figures do not mix.
//
// Usage: node score.js [--fixture ./fixture] [--models ./models] [--threads 2]
//                      [--engines parakeet,whisper-base.en] [--json results/score.json]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadEngine, readWave } from "./src/engines.js";
import { hotwordRecall, quantile, wordErrorRate } from "./src/text.js";

const { values } = parseArgs({
  options: {
    fixture: { type: "string", default: "./fixture" },
    models: { type: "string", default: "./models" },
    threads: { type: "string", default: "2" },
    engines: { type: "string", default: "parakeet,whisper-base.en" },
    json: { type: "string" },
    child: { type: "string" },
  },
});

function runEngine(name) {
  const manifest = JSON.parse(readFileSync(join(values.fixture, "manifest.json"), "utf8"));
  const rssBefore = process.memoryUsage().rss;
  const engine = loadEngine(name, values.models, Number(values.threads));
  const rssLoaded = process.memoryUsage().rss;
  // One warm-up decode: the first call pays for allocator and graph set-up.
  const warm = readWave(join(values.fixture, manifest.items[0].file));
  const t0 = performance.now();
  engine.transcribe(warm.samples, warm.sampleRate);
  const firstMs = performance.now() - t0;

  const cpu0 = process.cpuUsage();
  const items = [];
  let audioS = 0;
  for (const item of manifest.items) {
    const w = readWave(join(values.fixture, item.file));
    const t = performance.now();
    const hyp = engine.transcribe(w.samples, w.sampleRate);
    const ms = performance.now() - t;
    audioS += w.samples.length / w.sampleRate;
    items.push({ ...item, hyp, ms, seconds: w.samples.length / w.sampleRate });
  }
  const cpu = process.cpuUsage(cpu0);
  return {
    engine: name,
    label: engine.label,
    threads: Number(values.threads),
    loadMs: engine.loadMs,
    firstDecodeMs: firstMs,
    rssLoadedMB: (rssLoaded - rssBefore) / 2 ** 20,
    peakRssMB: process.resourceUsage().maxRSS / 1024,
    cpuSecondsPerAudioSecond: (cpu.user + cpu.system) / 1e6 / audioS,
    audioSeconds: audioS,
    items,
  };
}

function summarize(r) {
  const conditions = [...new Set(r.items.map((i) => i.condition))];
  const byCondition = {};
  for (const c of [...conditions, "all"]) {
    const sel = c === "all" ? r.items : r.items.filter((i) => i.condition === c);
    const hw = hotwordRecall(sel.map((i) => ({ hyp: i.hyp, hotwords: i.hotwords })));
    const addressed = sel.filter((i) => i.addressed);
    const nameHits = hotwordRecall(addressed.map((i) => ({ hyp: i.hyp, hotwords: ["Betty"] })));
    byCondition[c] = {
      n: sel.length,
      wer: wordErrorRate(sel.map((i) => ({ ref: i.text, hyp: i.hyp }))),
      hotwordRecall: hw.recall,
      hotwordHits: `${hw.hits}/${hw.expected}`,
      addressedNameRecall: nameHits.recall,
      addressedNameHits: `${nameHits.hits}/${nameHits.expected}`,
    };
  }
  const hwAll = hotwordRecall(r.items.map((i) => ({ hyp: i.hyp, hotwords: i.hotwords })));
  const perHotword = Object.fromEntries(
    [...hwAll.per.entries()].map(([k, v]) => [k, `${v.hits}/${v.expected}`]),
  );
  const ms = r.items.map((i) => i.ms);
  const rtf = r.items.map((i) => i.ms / 1000 / i.seconds);
  return {
    engine: r.engine,
    label: r.label,
    threads: r.threads,
    loadMs: Math.round(r.loadMs),
    firstDecodeMs: Math.round(r.firstDecodeMs),
    rssLoadedMB: Math.round(r.rssLoadedMB),
    peakRssMB: Math.round(r.peakRssMB),
    cpuSecondsPerAudioSecond: +r.cpuSecondsPerAudioSecond.toFixed(3),
    decodeMsP50: Math.round(quantile(ms, 0.5)),
    decodeMsP95: Math.round(quantile(ms, 0.95)),
    rtfP50: +quantile(rtf, 0.5).toFixed(3),
    byCondition,
    perHotword,
  };
}

const pct = (x) => `${(100 * x).toFixed(1)}%`;

function report(results) {
  const lines = [];
  lines.push(
    "| engine | threads | load ms | RSS after load MB | peak RSS MB | decode p50 ms | decode p95 ms | RTF p50 | CPU s per audio s |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const { summary: s } of results) {
    lines.push(
      `| ${s.label} | ${s.threads} | ${s.loadMs} | ${s.rssLoadedMB} | ${s.peakRssMB} | ${s.decodeMsP50} | ${s.decodeMsP95} | ${s.rtfP50} | ${s.cpuSecondsPerAudioSecond} |`,
    );
  }
  lines.push("");
  lines.push('| engine | condition | WER | hotword recall | "Betty" on addressed lines |');
  lines.push("| --- | --- | --- | --- | --- |");
  for (const { summary: s } of results) {
    for (const [c, v] of Object.entries(s.byCondition)) {
      lines.push(
        `| ${s.label} | ${c} | ${pct(v.wer)} | ${v.hotwordHits} (${pct(v.hotwordRecall)}) | ${v.addressedNameHits} |`,
      );
    }
  }
  lines.push("");
  const names = Object.keys(results[0].summary.perHotword);
  lines.push(`| hotword | ${results.map((r) => r.summary.label).join(" | ")} |`);
  lines.push(`| --- | ${results.map(() => "---").join(" | ")} |`);
  for (const n of names) {
    lines.push(`| ${n} | ${results.map((r) => r.summary.perHotword[n]).join(" | ")} |`);
  }
  return lines.join("\n");
}

if (values.child) {
  process.stdout.write(JSON.stringify(runEngine(values.child)));
} else {
  const self = fileURLToPath(import.meta.url);
  const results = values.engines.split(",").map((name) => {
    process.stderr.write(`scoring ${name}...\n`);
    const out = execFileSync(
      process.execPath,
      [
        self,
        "--child",
        name,
        "--fixture",
        values.fixture,
        "--models",
        values.models,
        "--threads",
        values.threads,
      ],
      { maxBuffer: 64 * 2 ** 20, stdio: ["ignore", "pipe", "inherit"] },
    );
    const raw = JSON.parse(out.toString());
    return { summary: summarize(raw), raw };
  });
  console.log(report(results));
  if (values.json) {
    mkdirSync(dirname(values.json), { recursive: true });
    writeFileSync(values.json, JSON.stringify(results, null, 2) + "\n");
  }
}
