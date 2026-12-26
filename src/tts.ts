import { QuorumError } from "./errors.js";
import { timedUpstream, type Metrics } from "./metrics.js";

/**
 * Client for the shared Kokoro TTS service: OpenAI-compatible `POST /v1/audio/speech` with
 * `response_format: "pcm"`, which answers raw 24 kHz 16-bit little-endian mono samples. Auth is
 * the `X-API-Key` header, the same one the Vexa bot sends (core/meetings/services/bot
 * tts-playback.ts).
 */

const SPEECH_PATH = "/v1/audio/speech";
/**
 * The `model` field when QUORUM_TTS_MODEL is unset. Kokoro ignores `model` beyond accepting the
 * OpenAI names; Vexa's bot sends this one too. A gateway that routes on `model` needs its own id.
 */
export const DEFAULT_TTS_MODEL = "tts-1";
const MAX_DETAIL_CHARS = 200;

export interface TtsClientOptions {
  url: string;
  token: () => string | undefined;
  /** The `model` field (QUORUM_TTS_MODEL); default DEFAULT_TTS_MODEL. */
  model?: string;
  timeoutMs: number;
  /** Records each request to the service in quorum_upstream_* (service="tts"). */
  metrics?: Metrics;
  fetchImpl?: typeof fetch;
}

export function speechUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return trimmed.endsWith(SPEECH_PATH) ? trimmed : trimmed + SPEECH_PATH;
}

export class TtsClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: TtsClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Synthesizes `text` and returns 24 kHz s16le mono PCM. Failures are `upstream_error`. */
  synthesize(text: string, voice: string): Promise<Buffer> {
    return timedUpstream(this.opts.metrics, "tts", () => this.request(text, voice));
  }

  private async request(text: string, voice: string): Promise<Buffer> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = this.opts.token();
    if (token) {
      headers["X-API-Key"] = token;
    }
    let res: Response;
    let body: Buffer;
    try {
      res = await this.fetchImpl(speechUrl(this.opts.url), {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.opts.model ?? DEFAULT_TTS_MODEL,
          input: text,
          voice,
          response_format: "pcm",
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
      body = Buffer.from(await res.arrayBuffer());
    } catch {
      throw new QuorumError("upstream_error", "TTS service unreachable or timed out");
    }
    if (!res.ok) {
      const detail = body.toString("utf8").slice(0, MAX_DETAIL_CHARS).trim();
      throw new QuorumError(
        "upstream_error",
        `TTS service answered ${res.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    if (body.length === 0) {
      throw new QuorumError("upstream_error", "TTS service returned no audio");
    }
    return body;
  }
}
