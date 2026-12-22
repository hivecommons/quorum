#!/usr/bin/env node
// Opt-in Parakeet drop-in for the realtime transcription tier (Spike B's server-side variant).
// Point QUORUM_TRANSCRIBE_URL at it instead of the faster-whisper base.en service; quorum needs
// no change. Not deployed anywhere by this repository.
//
// Usage: node server.js [--models ./models] [--port 8000] [--host 127.0.0.1] [--threads 2] [--engine parakeet]
// Env: API_TOKEN (optional on loopback) requires a matching X-API-Key header, and is required
// to bind beyond loopback: the server refuses an unauthenticated non-loopback bind.
import { parseArgs } from "node:util";
import { loadEngine } from "./src/engines.js";
import { assertBindAuthenticated, createTranscriptionServer } from "./src/service.js";

const { values } = parseArgs({
  options: {
    models: { type: "string", default: "./models" },
    port: { type: "string", default: "8000" },
    host: { type: "string", default: "127.0.0.1" },
    threads: { type: "string", default: "2" },
    engine: { type: "string", default: "parakeet" },
  },
});

const token = process.env.API_TOKEN || undefined;
assertBindAuthenticated(values.host, token);
const engine = loadEngine(values.engine, values.models, Number(values.threads));
console.log(`${engine.label} loaded in ${Math.round(engine.loadMs)} ms`);
const server = createTranscriptionServer({
  model: values.engine,
  token,
  transcribe: (samples, rate) => engine.transcribeAsync(samples, rate),
});
server.listen(Number(values.port), values.host, () => {
  console.log(`listening on ${values.host}:${values.port}`);
});
