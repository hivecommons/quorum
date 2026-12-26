import { QuorumError } from "./errors.js";
import { timedUpstream, type Metrics } from "./metrics.js";
import { sleep } from "./sleep.js";

/**
 * Client for the shared CPU transcription service (hivecommons/vexa
 * core/meetings/services/transcription): OpenAI-compatible `POST /v1/audio/transcriptions`,
 * multipart, auth by `X-API-Key` when the service has an API_TOKEN.
 *
 * Names the speakers are likely to say (the bot's own display name first) go in the Whisper
 * `prompt` (faster-whisper's `initial_prompt`) and, as single words, in `hotwords` (faster-whisper's
 * hotwords; a service without that field ignores it), so Whisper spells them instead of a
 * sound-alike ("Betty", not "Eddie").
 *
 * The service sheds load with 503 (and Retry-After) while its worker is busy. A request answered
 * 429 or 5xx, or one that never got an answer, is retried with exponential backoff and jitter
 * before the caller drops the audio.
 */

const TRANSCRIPTIONS_PATH = "/v1/audio/transcriptions";
/**
 * The `model` form field when QUORUM_TRANSCRIBE_MODEL is unset. The bundled service ignores it (it
 * runs its own MODEL_SIZE) but the OpenAI form requires one; a gateway that routes on `model`
 * needs its own id instead.
 */
export const DEFAULT_TRANSCRIBE_MODEL = "whisper-1";
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_SERVER_ERROR_MAX = 599;
const MS_PER_S = 1000;
/** Whisper reads at most about 224 prompt tokens; a few names never come near that. */
export const PROMPT_MAX_CHARS = 400;

export interface RetryPolicy {
  /** Total tries per segment, the first included (QUORUM_TRANSCRIBE_MAX_ATTEMPTS). */
  maxAttempts: number;
  /** Backoff before the second try; doubles each time (QUORUM_TRANSCRIBE_BACKOFF_BASE_MS). */
  backoffBaseMs: number;
  /** Ceiling on one backoff, Retry-After included (QUORUM_TRANSCRIBE_BACKOFF_MAX_MS). */
  backoffMaxMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 4,
  backoffBaseMs: 250,
  backoffMaxMs: 4000,
};

export interface TranscriberOptions {
  url: string;
  token: () => string | undefined;
  language?: string;
  /** The `model` form field (QUORUM_TRANSCRIBE_MODEL); default DEFAULT_TRANSCRIBE_MODEL. */
  model?: string;
  timeoutMs: number;
  /** Vocabulary for every request (QUORUM_TRANSCRIBE_HOTWORDS), after the per-call hints. */
  hotwords?: string[];
  retry?: Partial<RetryPolicy>;
  /** Records each request to the service in quorum_upstream_* (service="transcribe"). */
  metrics?: Metrics;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Uniform [0, 1); the jitter source. */
  random?: () => number;
}

export interface TranscribeOptions {
  /** Names to bias recognition toward, most important first (the bot's display name). */
  hints?: string[];
  /** Total tries for this call, the first included; default the client's retry policy. */
  maxAttempts?: number;
}

export function transcriptionsUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return trimmed.endsWith(TRANSCRIPTIONS_PATH) ? trimmed : trimmed + TRANSCRIPTIONS_PATH;
}

/**
 * The names a bot answers to: its display name and that name's first word ("Betty Bee from the
 * hive" is called "Betty"), deduplicated case-insensitively, order kept.
 */
export function nameHints(displayName: string | undefined): string[] {
  const name = (displayName ?? "").trim();
  if (!name) {
    return [];
  }
  const first = name.split(/\s+/)[0] ?? "";
  return dedupe([first, name]);
}

function dedupe(words: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words.map((x) => x.trim()).filter(Boolean)) {
    const k = w.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(w);
    }
  }
  return out;
}

/** The Whisper prompt for these names, or undefined when there are none. */
export function buildPrompt(names: string[]): string | undefined {
  const words = dedupe(names);
  if (!words.length) {
    return undefined;
  }
  let prompt = "";
  for (const w of words) {
    const next = prompt ? `${prompt}, ${w}` : w;
    if (next.length + 1 > PROMPT_MAX_CHARS) {
      break;
    }
    prompt = next;
  }
  return prompt ? `${prompt}.` : undefined;
}

/**
 * The hotwords: each hint's first word (the name the bot is called by) and every vocabulary entry
 * as written, deduplicated, comma-separated, cut at PROMPT_MAX_CHARS on an entry boundary.
 */
export function buildHotwords(hints: string[], vocabulary: string[] = []): string | undefined {
  const words = dedupe([...hints.map((n) => n.trim().split(/\s+/)[0] ?? ""), ...vocabulary]);
  let out = "";
  for (const w of words) {
    const next = out ? `${out}, ${w}` : w;
    if (next.length > PROMPT_MAX_CHARS) break;
    out = next;
  }
  return out || undefined;
}

/** Whether an HTTP status is worth another try (busy, overloaded, or a server fault). */
export function isRetryableStatus(status: number): boolean {
  return (
    status === HTTP_TOO_MANY_REQUESTS ||
    (status >= HTTP_SERVER_ERROR_MIN && status <= HTTP_SERVER_ERROR_MAX)
  );
}

/** Retry-After in ms (delta seconds only; the service never sends a date), or undefined. */
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  const s = raw === null ? NaN : Number(raw);
  return Number.isFinite(s) && s >= 0 ? s * MS_PER_S : undefined;
}

class Retryable extends Error {
  constructor(
    message: string,
    readonly afterMs?: number,
  ) {
    super(message);
  }
}

export class Transcriber {
  private readonly fetchImpl: typeof fetch;
  private readonly retry: RetryPolicy;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(private readonly opts: TranscriberOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.retry = { ...DEFAULT_RETRY, ...opts.retry };
    this.retry.maxAttempts = Math.max(1, Math.floor(this.retry.maxAttempts));
    this.sleep = opts.sleep ?? sleep;
    this.random = opts.random ?? Math.random;
  }

  /** Backoff before try `attempt + 1`: full jitter over base * 2^(attempt-1), at least Retry-After. */
  backoffMs(attempt: number, afterMs?: number): number {
    const { backoffBaseMs, backoffMaxMs } = this.retry;
    const exp = Math.min(backoffMaxMs, backoffBaseMs * 2 ** (attempt - 1));
    const jittered = exp / 2 + this.random() * (exp / 2);
    return Math.min(backoffMaxMs, Math.max(jittered, afterMs ?? 0));
  }

  async transcribe(wav: Buffer, call: TranscribeOptions = {}): Promise<string> {
    const hints = call.hints ?? [];
    const vocabulary = this.opts.hotwords ?? [];
    const prompt = buildPrompt([...hints, ...vocabulary]);
    const hotwords = buildHotwords(hints, vocabulary);
    const maxAttempts = Math.max(1, Math.floor(call.maxAttempts ?? this.retry.maxAttempts));
    for (let attempt = 1; ; attempt++) {
      try {
        return await timedUpstream(this.opts.metrics, "transcribe", () =>
          this.once(wav, prompt, hotwords),
        );
      } catch (err) {
        if (!(err instanceof Retryable)) {
          throw err;
        }
        if (attempt >= maxAttempts) {
          throw new QuorumError(
            "upstream_error",
            `${err.message} (gave up after ${attempt} attempt${attempt === 1 ? "" : "s"})`,
          );
        }
        await this.sleep(this.backoffMs(attempt, err.afterMs));
      }
    }
  }

  private async once(
    wav: Buffer,
    prompt: string | undefined,
    hotwords: string | undefined,
  ): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
    form.append("model", this.opts.model ?? DEFAULT_TRANSCRIBE_MODEL);
    form.append("temperature", "0");
    form.append("response_format", "json");
    if (this.opts.language) {
      form.append("language", this.opts.language);
    }
    if (prompt) {
      form.append("prompt", prompt);
    }
    if (hotwords) {
      form.append("hotwords", hotwords);
    }
    const headers: Record<string, string> = {};
    const token = this.opts.token();
    if (token) {
      headers["X-API-Key"] = token;
    }
    let res: Response;
    try {
      res = await this.fetchImpl(transcriptionsUrl(this.opts.url), {
        method: "POST",
        body: form,
        headers,
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch {
      throw new Retryable("transcription service unreachable or timed out");
    }
    if (!res.ok) {
      const message = `transcription service answered ${res.status}`;
      if (isRetryableStatus(res.status)) {
        throw new Retryable(message, retryAfterMs(res));
      }
      throw new QuorumError("upstream_error", message);
    }
    let body: { text?: unknown } | null | undefined;
    try {
      body = (await res.json()) as typeof body;
    } catch (err) {
      // The request's timeout also covers the body: only a parse error is the service's answer.
      if (!(err instanceof SyntaxError)) {
        throw new Retryable("transcription service unreachable or timed out");
      }
    }
    // Silence is `{"text": ""}`. Without the field the speech is lost, so it must not read as silence.
    if (typeof body?.text !== "string") {
      throw new QuorumError(
        "upstream_error",
        `transcription service answered ${res.status} without a transcript`,
      );
    }
    return body.text.trim();
  }
}
