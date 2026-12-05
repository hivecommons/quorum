/**
 * Client for the shared Kokoro TTS gateway. Mirrors quorum's src/tts.ts: OpenAI-compatible
 * `POST /v1/audio/speech` with `response_format: "pcm"`, answering raw 24 kHz s16le mono.
 * `fetchImpl` is injectable so unit tests never touch the network.
 */

const SPEECH_PATH = "/v1/audio/speech";
const MODEL = "tts-1";
const MAX_DETAIL_CHARS = 200;
const DEFAULT_TIMEOUT_MS = 30_000;

export class TtsError extends Error {}

export function speechUrl(base) {
  const trimmed = base.replace(/\/+$/, "");
  return trimmed.endsWith(SPEECH_PATH) ? trimmed : trimmed + SPEECH_PATH;
}

/**
 * Synthesizes `text` and returns 24 kHz mono PCM. The error never contains the token; the
 * upstream body is truncated and only surfaced for non-2xx answers.
 */
export async function synthesize({
  baseUrl,
  token,
  text,
  voice,
  speed,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-API-Key"] = token;
  const payload = { model: MODEL, input: text, voice, response_format: "pcm" };
  // Only send speed when it is a real variation: the default request shape stays byte-identical.
  if (typeof speed === "number" && speed > 0 && speed !== 1) payload.speed = speed;
  let res;
  let body;
  try {
    res = await fetchImpl(speechUrl(baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = Buffer.from(await res.arrayBuffer());
  } catch {
    throw new TtsError("TTS service unreachable or timed out");
  }
  if (!res.ok) {
    const detail = body.toString("utf8").slice(0, MAX_DETAIL_CHARS).trim();
    throw new TtsError(`TTS service answered ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  if (body.length === 0) {
    throw new TtsError("TTS service returned no audio");
  }
  return body;
}
