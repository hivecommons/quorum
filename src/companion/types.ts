/** Companion adapter state, outbox contracts, and text segment validation. */

import type { Config } from "../config.js";
import { QuorumError } from "../errors.js";
import type { Logger } from "../log.js";
import type { Person } from "../meeting.js";
import type { Metrics } from "../metrics.js";
import type { Transcriber } from "../transcribe.js";
import type { TtsClient } from "../tts.js";
import type { Segmenter } from "./segmenter.js";
import type { CompanionTone } from "./tone.js";

export const COMPANION_CHANNELS = ["call", "mic"] as const;
export type CompanionChannel = (typeof COMPANION_CHANNELS)[number];

/** The speaker every `call` segment is attributed to: the meeting client mixes everyone else. */
export const CALL_SPEAKER: Person = { id: "call", name: "Call" };
export const DEFAULT_HOST_NAME = "Host";

export function isCompanionChannel(v: string | null | undefined): v is CompanionChannel {
  return (COMPANION_CHANNELS as readonly string[]).includes(v ?? "");
}

/** A chunk arrived out of order: `expected` is the seq the channel wants next. */
export class ChunkGapError extends QuorumError {
  constructor(readonly expected: number) {
    super("invalid_argument", `chunk out of order; expected seq ${expected}`);
  }
}

export interface OutboxLine {
  seq: number;
  text: string;
  at: string;
}

/** A spoken line for the companion to play: `audio` is a base64 24 kHz mono 16-bit WAV file. */
export interface OutboxSpeech {
  id: number;
  text: string;
  audio: string;
  duration_ms: number;
}

/** GET /companion/outbox. */
export interface CompanionOutbox {
  lines: OutboxLine[];
  next_seq: number;
  /**
   * The oldest seq still buffered (the next seq to be assigned when the outbox is empty). A window
   * whose cursor is below `first_seq - 1` has missed lines: the outbox was full and evicted them.
   */
  first_seq: number;
  /** Play the listening tone now (once per tone asked for). */
  tone: boolean;
  /** Play this line now; present once per say, only on meetings joined with speech allowed. */
  speech?: OutboxSpeech;
  /**
   * Stop this clip if it is still playing (QUORUM_BARGE_IN or say.cancel). Sent once, next to
   * `tone`: the id of the clip that was cut short. An older companion ignores the field, so
   * barge-in on the companion needs a companion release that reads it.
   */
  cancel_speech?: number;
}

/** What the companion reports about a spoken clip (POST /companion/speech). */
export type SpeechStatus = "played" | "failed";

/** The longest text a companion segment may carry (a 20 s utterance is a few hundred). */
export const COMPANION_SEGMENT_MAX_CHARS = 2000;

/** One transcribed utterance (POST /companion/segments), times in ms on the channel's clock. */
export interface TextSegmentInput {
  start_ms: number;
  end_ms: number;
  /** Where the last speech ended, when the companion reports it (optional, for timing). */
  speech_end_ms?: number;
  text: string;
}

/** Whether a body parses as a text segment an utterance could have produced. */
export function parseTextSegment(body: unknown): TextSegmentInput | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const b = body as Record<string, unknown>;
  const { start_ms, end_ms, speech_end_ms, text } = b;
  if (
    typeof start_ms !== "number" ||
    !Number.isFinite(start_ms) ||
    start_ms < 0 ||
    typeof end_ms !== "number" ||
    !Number.isFinite(end_ms) ||
    end_ms < start_ms ||
    (speech_end_ms !== undefined &&
      (typeof speech_end_ms !== "number" || !Number.isFinite(speech_end_ms) || speech_end_ms < 0))
  ) {
    return undefined;
  }
  if (typeof text !== "string" || text.length === 0 || text.length > COMPANION_SEGMENT_MAX_CHARS) {
    return undefined;
  }
  return { start_ms, end_ms, ...(speech_end_ms !== undefined ? { speech_end_ms } : {}), text };
}

export function isSpeechStatus(v: string | null | undefined): v is SpeechStatus {
  return v === "played" || v === "failed";
}

/**
 * How a clip in progress ends: undefined when the companion reported it played, `cancelled` on a
 * barge-in, otherwise the error its say answers.
 */
export type SpeechEnd = QuorumError | "cancelled" | undefined;

/** A clip handed to the companion that has not settled yet. */
export interface PendingSpeech {
  clip: OutboxSpeech;
  fetched: boolean;
  settle: (end?: SpeechEnd) => void;
}

/** An utterance transcribed ahead of its end; `text` is undefined when the request failed. */
export interface Early {
  startMs: number;
  speechEndMs: number;
  sentAt: number;
  doneAt: number | undefined;
  text: Promise<string | undefined>;
}

export interface ChannelState {
  segmenter: Segmenter;
  nextSeq: number;
  /**
   * The next text-segment seq this channel wants (QUORUM_COMPANION_TEXT_SEGMENTS). A channel's
   * text seqs are independent of its audio seqs, so a companion that switches modes mid-meeting
   * cannot trip the audio gap check (both routes at once is not a supported state, but it must
   * not corrupt either).
   */
  textNextSeq: number;
  /**
   * Wall clock minus audio clock, the least seen: a chunk cannot arrive before its last sample
   * was captured, so the smallest difference is the best estimate of when audio time zero was.
   */
  clockOffsetMs: number;
  /** The open utterance's last speech end and when the chunk holding it arrived. */
  speechEndMs: number;
  speechEndReceivedAt: number;
  early: Early | undefined;
  /** The clip this channel's speech already stopped, so a clip is cancelled at most once. */
  bargedClipId: number | undefined;
  /** VAD drops counted in the current window, and their speech ms. */
  vadDrops: number;
  vadDroppedSpeechMs: number;
  /** When the current VAD drop window started (undefined: no drops counted yet). */
  vadWindowAt: number | undefined;
  /** When the last VAD drop summary was written (undefined: never). */
  vadSummaryAt: number | undefined;
}

/**
 * One final segment's stages, in milliseconds. `capture_ms` is the last speech sample to the
 * chunk holding it arriving (the companion's own chunking and the network), `endpoint_ms` that
 * arrival to the end of the utterance being known, `stt_ms` the transcription request that gave
 * the text, `total_ms` the last speech sample to the segment event. `early` says the text came
 * from the early transcription, so `stt_ms` overlapped the wait for the end.
 */
export interface SegmentTiming {
  channel: CompanionChannel;
  clip_ms: number;
  capture_ms: number;
  endpoint_ms: number;
  stt_ms: number;
  total_ms: number;
  early: boolean;
}

export interface Live {
  hostName: string;
  channels: Map<CompanionChannel, ChannelState>;
  outbox: OutboxLine[];
  outboxSeq: number;
  /** First and last seq evicted since the last overflow warn (undefined: none yet). */
  outboxEvictedFirst: number | undefined;
  outboxEvictedLast: number | undefined;
  /** When the last overflow warn was written (undefined: never). */
  outboxWarnAt: number | undefined;
  /** Highest outbox seq the companion has fetched. */
  readSeq: number;
  /** When the companion last fetched its outbox (undefined: never). */
  polledAt: number | undefined;
  /** The listening tone waiting to be fetched, and the count of what became of each one. */
  tone: CompanionTone;
  /** Transcriptions run one after another so segments stay in spoken order. */
  chain: Promise<void>;
  /** Utterances queued on the chain and not yet settled. */
  pending: number;
  /** Set once leave gave up waiting: what is still queued is skipped. */
  closed: boolean;
  /** Utterances dropped because the backlog was full, for a rate-limited warn. */
  backlogDropped: number;
  /** Joined with speech_allowed: say hands lines to the companion to play. */
  speechAllowed: boolean;
  /** Last spoken clip id handed out. */
  speechSeq: number;
  /** The clip the companion is to fetch or play (one at a time). */
  speech: PendingSpeech | undefined;
  /** The clip to stop on the next outbox fetch (QUORUM_BARGE_IN), delivered once. */
  cancelClipId: number | undefined;
  /** say calls run one after another so lines never play over each other. */
  sayChain: Promise<unknown>;
  /** say calls not settled yet: the clip in progress and those queued behind it. */
  saysInFlight: number;
  /** Bumped by each barge-in; a say that started under an older value is cancelled. */
  sayGeneration: number;
  /** When the meeting went live; the fuse for a companion that never fetched at all. */
  joinedAt: number;
  /** The staleness watchdog's interval (QUORUM_COMPANION_WATCHDOG_S; undefined: off or cleared). */
  watchdog: ReturnType<typeof setInterval> | undefined;
}

export interface CompanionAdapterOptions {
  config: Config;
  log: Logger;
  transcriber: Transcriber | undefined;
  metrics?: Metrics | undefined;
  /** Present when QUORUM_TTS_URL is set: meetings joined with speech_allowed can speak. */
  tts?: TtsClient | undefined;
  /** Wall clock in ms; tests replace it. */
  now?: () => number;
}

export interface ChunkResult {
  seq: number;
  duplicate: boolean;
}
