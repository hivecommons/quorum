// An OpenAI-compatible transcription endpoint with the same wire shape as the shared
// transcription service quorum calls (src/transcribe.ts): multipart POST
// /v1/audio/transcriptions with a WAV `file`, answer {"text": ...}, X-API-Key auth when a token
// is set, and 503 with Retry-After while the single worker is busy. `model`, `prompt`,
// `hotwords`, `language` and `temperature` are accepted and ignored: Parakeet takes no prompt.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { parseWav, WavError } from "./wav.js";

const PATH = "/v1/audio/transcriptions";
const MAX_BODY = 32 * 2 ** 20;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

function digest(s) {
  return createHash("sha256").update(s).digest();
}

/**
 * Constant-time X-API-Key check: both sides are hashed first so lengths never leak, the same
 * shape as the main service's bearer check in src/http.ts.
 * @param {string | string[] | undefined} header the request's `x-api-key` header
 * @param {string} token the configured token
 */
export function apiKeyMatches(header, token) {
  const presented = (Array.isArray(header) ? header[0] : header) ?? "";
  const ok = timingSafeEqual(digest(presented), digest(token));
  return ok && presented.length > 0;
}

/**
 * The endpoint transcribes arbitrary submitted audio on the caller's word, so a bind beyond
 * loopback must be authenticated: refuse an unauthenticated non-loopback bind at startup
 * instead of serving anyone who can reach the host.
 * @param {string} host the address the server would bind
 * @param {string | undefined} token the configured API token, if any
 */
export function assertBindAuthenticated(host, token) {
  if (token || LOOPBACK_HOSTS.has(host)) {
    return;
  }
  throw new Error(
    `refusing to bind ${host} without a token: set API_TOKEN, or stay on loopback with --host 127.0.0.1`,
  );
}

function send(res, status, body, headers = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(json);
}

/**
 * @param {object} opts
 * @param {(samples: Float32Array, sampleRate: number) => Promise<string>} opts.transcribe
 * @param {string} [opts.token] require this X-API-Key when set
 * @param {string} opts.model reported by /healthz
 * @param {number} [opts.maxConcurrent] decodes in flight before answering 503 (default 1)
 */
export function createTranscriptionServer(opts) {
  const maxConcurrent = opts.maxConcurrent ?? 1;
  let inFlight = 0;
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
      send(res, 200, { ok: true, model: opts.model, inFlight });
      return;
    }
    if (url.pathname !== PATH) {
      send(res, 404, { error: "not found" });
      return;
    }
    if (req.method !== "POST") {
      send(res, 405, { error: "method not allowed" }, { allow: "POST" });
      return;
    }
    if (opts.token && !apiKeyMatches(req.headers["x-api-key"], opts.token)) {
      send(res, 401, { error: "unauthorized" });
      return;
    }
    if (inFlight >= maxConcurrent) {
      req.resume();
      send(res, 503, { error: "busy" }, { "retry-after": "1" });
      return;
    }
    inFlight += 1;
    try {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) {
          send(res, 413, { error: "body too large" });
          return;
        }
        chunks.push(c);
      }
      const ct = req.headers["content-type"] ?? "";
      if (!ct.startsWith("multipart/form-data")) {
        send(res, 415, { error: "want multipart/form-data" });
        return;
      }
      let form;
      try {
        form = await new Request("http://localhost", {
          method: "POST",
          headers: { "content-type": ct },
          body: Buffer.concat(chunks),
        }).formData();
      } catch {
        send(res, 400, { error: "bad multipart body" });
        return;
      }
      const file = form.get("file");
      if (!file || typeof file === "string") {
        send(res, 400, { error: "missing file" });
        return;
      }
      let wav;
      try {
        wav = parseWav(Buffer.from(await file.arrayBuffer()));
      } catch (err) {
        if (err instanceof WavError) {
          send(res, 400, { error: err.message });
          return;
        }
        throw err;
      }
      const t0 = performance.now();
      const text = await opts.transcribe(wav.samples, wav.sampleRate);
      send(res, 200, { text }, { "x-decode-ms": String(Math.round(performance.now() - t0)) });
    } catch (err) {
      send(res, 500, { error: String(err?.message ?? err) });
    } finally {
      inFlight -= 1;
    }
  });
}
