#!/usr/bin/env node
// Q2 placement cost bench: onnxruntime-node inside quorum (spike C, hivecommons/hive#21411).
//
// Measures, on precomputed Whisper features of the synthetic cost fixture (see
// precompute_features.py): the require() of onnxruntime-node, session creation, per-call
// inference wall time and CPU, and the process's resident set. The Whisper front end has no
// JavaScript port in this spike, so the per-call numbers are inference only; the companion
// bench reports the front end's cost separately as the best available proxy (README.md).
//
// Usage: node bench_node.mjs --model PATH --features-dir DIR --ort-dir DIR
//        [--warmup N] [--calls N] [--json OUT]

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    'features-dir': { type: 'string' },
    'ort-dir': { type: 'string' },
    warmup: { type: 'string', default: '10' },
    calls: { type: 'string', default: '30' },
    json: { type: 'string' },
  },
});
if (!values.model || !values['features-dir'] || !values['ort-dir']) {
  console.error(
    'usage: bench_node.mjs --model PATH --features-dir DIR --ort-dir DIR [--warmup N] [--calls N] [--json OUT]'
  );
  process.exit(2);
}
const warmup = Number(values.warmup);
const calls = Number(values.calls);

// Resolve onnxruntime-node from the install prefix, not from quorum's own dependencies: the
// placement ships next to quorum.mjs (see the Q2 section of ../README.md), not inside it.
const require = createRequire(path.join(values['ort-dir'], 'bench.js'));

let started = performance.now();
const ort = require('onnxruntime-node');
const requireMs = performance.now() - started;

started = performance.now();
const session = await ort.InferenceSession.create(values.model, {
  executionProviders: ['cpu'],
  graphOptimizationLevel: 'all',
  intraOpNumThreads: 1,
  interOpNumThreads: 1,
});
const sessionCreateMs = performance.now() - started;
const [inputName] = session.inputNames;
const [outputName] = session.outputNames;
const installed = JSON.parse(
  fs.readFileSync(path.join(values['ort-dir'], 'node_modules', 'onnxruntime-node', 'package.json'), 'utf8')
);

const files = fs
  .readdirSync(values['features-dir'])
  .filter((name) => name.endsWith('.features.json'))
  .sort();
if (files.length === 0) {
  console.error(`no *.features.json in ${values['features-dir']}`);
  process.exit(2);
}

function infer(features, mels, frames) {
  const tensor = new ort.Tensor('float32', Float32Array.from(features), [1, mels, frames]);
  return session.run({ [inputName]: tensor });
}

function readRecord(name) {
  const record = JSON.parse(
    fs.readFileSync(path.join(values['features-dir'], name), 'utf8')
  );
  return record;
}

let sanityProbability = null;
{
  const first = readRecord(files[0]);
  for (let i = 0; i < warmup; i++) {
    await infer(first.features, first.mels, first.frames);
  }
  const outputs = await infer(first.features, first.mels, first.frames);
  sanityProbability = outputs[outputName].data[0];
}

const wallMs = [];
const cpuBefore = process.cpuUsage();
for (const name of files) {
  const record = readRecord(name);
  for (let i = 0; i < calls; i++) {
    const callStarted = performance.now();
    await infer(record.features, record.mels, record.frames);
    wallMs.push(performance.now() - callStarted);
  }
}
const cpu = process.cpuUsage(cpuBefore);
const totalCalls = calls * files.length;
const cpuMsPerCall = (cpu.user + cpu.system) / 1000 / totalCalls;

const ordered = [...wallMs].sort((a, b) => a - b);
const percentile = (fraction) =>
  ordered[Math.min(ordered.length - 1, Math.round(fraction * (ordered.length - 1)))];

const result = {
  placement: `onnxruntime-node@${installed.version} (in process)`,
  startup_ms: null,
  require_ms: Math.round(requireMs * 1000) / 1000,
  session_create_ms: Math.round(sessionCreateMs * 1000) / 1000,
  calls: totalCalls,
  phrases: files.length,
  per_call_p50_ms: Math.round(percentile(0.5) * 1000) / 1000,
  per_call_p95_ms: Math.round(percentile(0.95) * 1000) / 1000,
  cpu_ms_per_call: Math.round(cpuMsPerCall * 1000) / 1000,
  rss_mb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
  peak_rss_mb:
    Math.round((process.resourceUsage().maxRSS / 1024) * 10) / 10, // maxRSS is kB on Linux
  sanity_probability: sanityProbability,
  note: 'inference only: the Whisper front end is not ported to JavaScript in this spike; add the front-end cost from the companion bench when comparing',
};

if (values.json) {
  fs.writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
}
console.log(JSON.stringify(result, null, 2));
