import type {
  ChatOutcome,
  ChatOptions,
  JoinArgs,
  PlatformAdapter,
  SayOptions,
  SayOutcome,
} from "../adapter.js";
import type { Config } from "../config.js";
import { encodeWav, TTS_SAMPLE_RATE } from "../audio.js";
import type { TtsClient } from "../tts.js";
import { nameHints, type Transcriber } from "../transcribe.js";
import { QuorumError } from "../errors.js";
import type { Logger } from "../log.js";
import { sleep } from "../sleep.js";
import type { Metrics } from "../metrics.js";
import type { Meeting, Person } from "../meeting.js";
import {
  COMPANION_SAMPLE_RATE,
  Segmenter,
  type OpenUtterance,
  type Utterance,
  type VadDrop,
} from "./segmenter.js";
import { CompanionTone } from "./tone.js";

/**
 * The `companion` platform: a desktop app on a person's own computer captures their meeting
 * client's audio (the `call` channel) and their microphone (the `mic` channel) and hive relays it
 * here as raw 16 kHz mono s16le PCM chunks. Nothing joins the meeting itself, so there is no bot
 * to detect and no meeting chat: lines hive posts go to an outbox the companion window reads.
 *
 * Each channel is segmented at silences (segmenter.ts) and every utterance is transcribed by the
 * shared Whisper service, one at a time per meeting so segments keep their spoken order.
 * Utterances the energy gate discards as noise never reach transcription, so they are counted in
 * quorum_companion_vad_dropped_total and logged (one debug line per drop, one warn per window
 * with many), else a QUORUM_COMPANION_VAD_THRESHOLD tuned above the speaker's level would empty
 * the transcript with every other signal green.
 *
 * Text segments (QUORUM_COMPANION_TEXT_SEGMENTS, off by default, spike B on
 * hivecommons/hive#21410): a companion that transcribes on the person's own computer POSTs the
 * transcribed utterances (with their times) to /companion/segments instead of PCM, and quorum
 * turns each into the same `segment` event with the same speaker attribution, without needing
 * QUORUM_TRANSCRIBE_URL. The audio routes are untouched; the flag only adds the input.
 *
 * Early transcription: the end of an utterance is only known once QUORUM_COMPANION_SILENCE_MS of
 * silence followed it, and the companion sends audio in chunks (one second in the desktop app), so
 * waiting for that before asking Whisper costs up to a whole chunk plus the transcription time.
 * Instead, as soon as an open utterance is followed by QUORUM_COMPANION_EARLY_MS of silence it is
 * transcribed ahead of its end (padded with silence to the length it would have at its end). The
 * answer goes out as a draft segment (`final:false`), and when
 * the silence then runs its full length with no more speech the same answer becomes the final
 * segment without a second request. If the speaker carries on, the early answer is dropped and the
 * utterance is transcribed whole when it ends, so a pause never cuts anyone off.
 *
 * Every final segment logs one `companion: segment timing` line with the stages from the last
 * speech sample to the segment event (see SegmentTiming).
 *
 * The listening tone (say.tone) is played by the companion on the person's own computer: tone()
 * marks one tone pending and the next outbox fetch carries `tone:true` once. It is only asked for
 * while the companion is fetching its outbox (connected), and a tone left unfetched past
 * QUORUM_COMPANION_TONE_TTL_MS is dropped, so a late chime never plays.
 *
 * Spoken replies (say) only for a meeting joined with speech_allowed: the line is synthesized by
 * the shared TTS service and the next outbox fetch carries it as `speech` (a base64 WAV clip),
 * once. say settles only when the companion reports the clip played (POST /companion/speech);
 * a clip not fetched within QUORUM_COMPANION_CONNECTED_MS answers platform_unavailable, one not
 * reported within QUORUM_SAY_CONFIRM_TIMEOUT_MS answers upstream_error. Lines of one meeting are
 * handed over one at a time. Quorum never speaks on its own: only say puts a clip in the outbox.
 *
 * Barge-in (cancelSpeech, the say.cancel tool): when a turn detector reports a person started
 * talking, every say in progress settles at once with `cancelled: true`. A clip the companion
 * already fetched is named once in the next outbox fetch as `cancel_speech` so the companion stops
 * playing it; a clip not fetched yet is withdrawn from the outbox, and says queued behind it are
 * never synthesized or handed over.
 *
 * The staleness watchdog (QUORUM_COMPANION_WATCHDOG_S, 0 off) is the companion's twin of the
 * Discord voice watchdog (#99): a meeting is live the moment join answers, and the only thing
 * that ever ends it is the caller, so a companion window that stops fetching mid-meeting (the
 * tab closed, the laptop asleep, the network dropped) would leave the meeting live forever.
 * The outbox-fetch freshness is the liveness signal — transcripts stopping is indistinguishable
 * from a quiet room — so while the meeting is live the watchdog polls each window's last fetch
 * against a sustained window, and a companion that has not fetched for the whole of it (twice
 * that when it never fetched at all: the page may just be slow to open) moves the meeting to
 * failed/companion_lost, so the state event hive already handles surfaces it and it can
 * re-invite, instead of a meeting pretending to be live.
 */

export const COMPANION_CHANNELS = ["call", "mic"] as const;
export type CompanionChannel = (typeof COMPANION_CHANNELS)[number];

const BYTES_PER_SAMPLE = 2;
const MS_PER_S = 1000;
/**
 * At most one outbox-overflow warn per window: an outbox that has overflowed stays full for the
 * rest of the meeting (fetching does not remove lines), so a burst is rate-limited by time, not
 * by waiting for it to end. Each warn names every seq evicted since the previous one.
 */
const OUTBOX_WARN_INTERVAL_MS = 60_000;
/**
 * The VAD drop window: a channel whose gate is tuned above the speaker's level drops every
 * utterance, so bursts are summarized by rate, not by waiting for them to end. A window with
 * fewer drops than VAD_WARN_DROPS is the gate doing its job on noise and stays at debug level;
 * drops scattered across windows never add up to the threshold.
 */
const VAD_WARN_INTERVAL_MS = 60_000;
/** Utterances dropped in one window before the summary is written at warn level. */
const VAD_WARN_DROPS = 10;
/** The speaker every `call` segment is attributed to: the meeting client mixes everyone else. */
export const CALL_SPEAKER: Person = { id: "call", name: "Call" };
export const DEFAULT_HOST_NAME = "Host";
const HOST_SPEAKER_ID = "host";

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
type SpeechEnd = QuorumError | "cancelled" | undefined;

/** A clip handed to the companion that has not settled yet. */
interface PendingSpeech {
  clip: OutboxSpeech;
  fetched: boolean;
  settle: (end?: SpeechEnd) => void;
}

/** An utterance transcribed ahead of its end; `text` is undefined when the request failed. */
interface Early {
  startMs: number;
  speechEndMs: number;
  sentAt: number;
  doneAt: number | undefined;
  text: Promise<string | undefined>;
}

interface ChannelState {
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

interface Live {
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

export class CompanionAdapter implements PlatformAdapter {
  private readonly live = new Map<string, Live>();
  private readonly now: () => number;
  /** Whether the one debug line about audio left untranscribed has been written. */
  private untranscribedLogged = false;

  constructor(private readonly opts: CompanionAdapterOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * For quorum_adapter_connected: whether a join can succeed. Audio can be transcribed, or the
   * companion sends text segments instead (QUORUM_COMPANION_TEXT_SEGMENTS, off by default), in
   * which case quorum needs no transcription service of its own.
   */
  connected(): boolean {
    return this.opts.transcriber !== undefined || this.opts.config.companionTextSegments;
  }

  async join(meeting: Meeting, args: JoinArgs): Promise<void> {
    if (!this.opts.transcriber && !this.opts.config.companionTextSegments) {
      throw new QuorumError(
        "platform_unavailable",
        "QUORUM_TRANSCRIBE_URL is not set, so companion audio cannot be transcribed",
      );
    }
    const { config } = this.opts;
    const live: Live = {
      hostName: args.hostName?.trim() || DEFAULT_HOST_NAME,
      channels: new Map<CompanionChannel, ChannelState>(),
      outbox: [],
      outboxSeq: 0,
      outboxEvictedFirst: undefined,
      outboxEvictedLast: undefined,
      outboxWarnAt: undefined,
      readSeq: 0,
      polledAt: undefined,
      tone: new CompanionTone(meeting.id, this.opts),
      chain: Promise.resolve(),
      speechAllowed: args.speechAllowed === true,
      speechSeq: 0,
      speech: undefined,
      cancelClipId: undefined,
      sayChain: Promise.resolve(),
      saysInFlight: 0,
      sayGeneration: 0,
      joinedAt: this.now(),
      watchdog: undefined,
    };
    for (const c of COMPANION_CHANNELS) {
      const state: ChannelState = {
        segmenter: new Segmenter({
          silenceMs: config.companionSilenceMs,
          minSpeechMs: config.companionMinSpeechMs,
          maxSegmentMs: config.companionMaxSegmentS * MS_PER_S,
          threshold: config.companionVadThreshold,
          onDrop: (drop) => this.vadDropped(meeting, c, state, drop),
        }),
        nextSeq: 0,
        textNextSeq: 0,
        clockOffsetMs: Number.POSITIVE_INFINITY,
        speechEndMs: 0,
        speechEndReceivedAt: 0,
        early: undefined,
        bargedClipId: undefined,
        vadDrops: 0,
        vadDroppedSpeechMs: 0,
        vadWindowAt: undefined,
        vadSummaryAt: undefined,
      };
      live.channels.set(c, state);
    }
    this.live.set(meeting.id, live);
    meeting.setState("live");
    this.armWatchdog(meeting, live);
  }

  private liveFor(meeting: Meeting): Live {
    const live = this.live.get(meeting.id);
    if (!live || meeting.state !== "live") {
      throw new QuorumError("not_live", `the meeting is ${meeting.state}, not live`);
    }
    return live;
  }

  /**
   * Stores chunk `seq` of one channel. Chunks are accepted in order only: a gap throws
   * ChunkGapError, and a chunk at or below the last stored seq is acknowledged and ignored (a
   * resend after a lost response).
   */
  audio(meeting: Meeting, channel: CompanionChannel, seq: number, body: Buffer): ChunkResult {
    const live = this.liveFor(meeting);
    const state = live.channels.get(channel) as ChannelState;
    if (seq < state.nextSeq) {
      return { seq, duplicate: true };
    }
    if (seq > state.nextSeq) {
      throw new ChunkGapError(state.nextSeq);
    }
    if (body.length % BYTES_PER_SAMPLE !== 0) {
      throw new QuorumError("invalid_argument", "a chunk must be whole 16-bit samples");
    }
    state.nextSeq += 1;
    const pcm = new Int16Array(body.length / BYTES_PER_SAMPLE);
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = body.readInt16LE(i * BYTES_PER_SAMPLE);
    }
    const receivedAt = this.now();
    const done = state.segmenter.push(pcm);
    state.clockOffsetMs = Math.min(state.clockOffsetMs, receivedAt - state.segmenter.receivedMs);
    for (const u of done) {
      this.enqueue(meeting, live, channel, state, u, receivedAt);
    }
    this.bargeIn(live, channel, state);
    this.transcribeEarly(meeting, live, channel, state, receivedAt);
    return { seq, duplicate: false };
  }

  /**
   * Stores text segment `seq` of one channel (QUORUM_COMPANION_TEXT_SEGMENTS, off by default):
   * an utterance the companion transcribed on the person's own computer, with its times on the
   * channel's audio clock. The seq follows the audio route's rules (in order from 0, a gap
   * throws ChunkGapError, a resend is acknowledged and ignored). Speaker attribution is the
   * audio route's, so hive sees the same `segment` events it always did; consent gating is
   * unchanged too: it happens at the meeting start, not per chunk.
   *
   * Returns the stored seq and whether it was a duplicate.
   */
  textSegment(
    meeting: Meeting,
    channel: CompanionChannel,
    seq: number,
    segment: TextSegmentInput,
  ): ChunkResult {
    const live = this.liveFor(meeting);
    const state = live.channels.get(channel) as ChannelState;
    if (seq < state.textNextSeq) {
      return { seq, duplicate: true };
    }
    if (seq > state.textNextSeq) {
      throw new ChunkGapError(state.textNextSeq);
    }
    state.textNextSeq += 1;
    const added = meeting.addSegment({
      key: `text:${channel}:${Math.round(segment.start_ms)}`,
      speaker: this.speaker(live, channel),
      text: segment.text,
      start: segment.start_ms / MS_PER_S,
      end: segment.end_ms / MS_PER_S,
      final: true,
    });
    if (added) {
      this.opts.log.info("companion: text segment", {
        seq: added.seq,
        channel,
        clip_ms: Math.round(segment.end_ms - segment.start_ms),
        chars: segment.text.length,
      });
    }
    return { seq, duplicate: false };
  }

  /**
   * Stops the line in progress when a person starts talking over it (QUORUM_BARGE_IN, off by
   * default). The trigger is the `mic` channel: an open utterance with at least
   * QUORUM_COMPANION_MIN_SPEECH_MS of speech. That is the energy segmenter, not smart-turn: it is
   * the conservative signal available today, and the turn model (#21472) narrows it later. The
   * `call` channel is deliberately not used, because it carries Betty's own voice and would cut
   * her off on her own echo. Each clip is cancelled at most once, so a person who keeps talking
   * also stops the next line, but a repeated chunk does not re-settle a clip.
   */
  private bargeIn(live: Live, channel: CompanionChannel, state: ChannelState): void {
    if (!this.opts.config.bargeIn || channel !== "mic") {
      return;
    }
    const open = state.segmenter.peek();
    if (!open || open.speechMs < this.opts.config.companionMinSpeechMs) {
      return;
    }
    const speech = live.speech;
    if (!speech || state.bargedClipId === speech.clip.id) {
      return;
    }
    state.bargedClipId = speech.clip.id;
    live.cancelClipId = speech.clip.id;
    this.opts.log.info("companion: barge-in, stopping the line in progress", {
      clip: speech.clip.id,
      speech_ms: open.speechMs,
    });
    speech.settle("cancelled");
  }

  /**
   * One utterance the energy VAD discarded as noise (its speech never reached
   * QUORUM_COMPANION_MIN_SPEECH_MS), through the callback the segmenter was built with. The audio
   * is gone before transcription, so no other signal moves: each drop is counted in
   * `quorum_companion_vad_dropped_total` and logged at debug, and a window with many drops is
   * summarized once at warn, so a QUORUM_COMPANION_VAD_THRESHOLD tuned above the speaker's level
   * is visible at the default log level without one line per utterance.
   */
  private vadDropped(
    meeting: Meeting,
    channel: CompanionChannel,
    state: ChannelState,
    drop: VadDrop,
  ): void {
    this.opts.metrics?.companionVadDropped(channel);
    this.opts.log.debug("companion: utterance dropped by the VAD noise gate", {
      meeting_id: meeting.id,
      channel,
      speech_ms: drop.speechMs,
      duration_ms: drop.durationMs,
    });
    const now = this.now();
    // A window that has gone stale starts over, so drops scattered across windows never add up
    // to the threshold: only a rate does.
    if (state.vadWindowAt === undefined || now - state.vadWindowAt >= VAD_WARN_INTERVAL_MS) {
      state.vadWindowAt = now;
      state.vadDrops = 0;
      state.vadDroppedSpeechMs = 0;
    }
    state.vadDrops += 1;
    state.vadDroppedSpeechMs += drop.speechMs;
    const canWarn =
      state.vadSummaryAt === undefined || now - state.vadSummaryAt >= VAD_WARN_INTERVAL_MS;
    if (state.vadDrops < VAD_WARN_DROPS || !canWarn) {
      return;
    }
    state.vadSummaryAt = now;
    this.opts.log.warn(
      "companion: VAD noise gate dropped many utterances; speech may be missing from the transcript",
      {
        meeting_id: meeting.id,
        channel,
        drops: state.vadDrops,
        speech_ms: Math.round(state.vadDroppedSpeechMs),
        min_speech_ms: this.opts.config.companionMinSpeechMs,
        vad_threshold: this.opts.config.companionVadThreshold,
      },
    );
    state.vadDrops = 0;
    state.vadDroppedSpeechMs = 0;
  }

  private speaker(live: Live, channel: CompanionChannel): Person {
    return channel === "mic" ? { id: HOST_SPEAKER_ID, name: live.hostName } : CALL_SPEAKER;
  }

  private segmentKey(channel: CompanionChannel, u: Utterance): string {
    return `${channel}:${Math.round(u.startMs)}`;
  }

  /** When the chunk holding the utterance's last speech arrived (an early answer may know). */
  private speechReceivedAt(state: ChannelState, u: Utterance, fallback: number): number {
    return state.speechEndMs === u.speechEndMs ? state.speechEndReceivedAt : fallback;
  }

  /**
   * Starts transcribing the open utterance ahead of its end once a short silence follows its last
   * speech, at most once per speech end, and publishes the answer as a draft while the utterance
   * is still open.
   */
  private transcribeEarly(
    meeting: Meeting,
    live: Live,
    channel: CompanionChannel,
    state: ChannelState,
    receivedAt: number,
  ): void {
    const open = state.segmenter.peek();
    if (!open) {
      return;
    }
    if (open.speechEndMs !== state.speechEndMs) {
      state.speechEndMs = open.speechEndMs;
      state.speechEndReceivedAt = receivedAt;
    }
    // No transcriber (text-segment mode): the audio is segmented for barge-in only.
    const transcriber = this.opts.transcriber;
    if (!transcriber) {
      return;
    }
    const { companionEarlyMs, companionMinSpeechMs } = this.opts.config;
    if (
      companionEarlyMs <= 0 ||
      open.trailingSilenceMs < companionEarlyMs ||
      open.speechMs < companionMinSpeechMs
    ) {
      return;
    }
    const prev = state.early;
    if (prev && prev.startMs === open.startMs && prev.speechEndMs === open.speechEndMs) {
      return;
    }
    const early: Early = {
      startMs: open.startMs,
      speechEndMs: open.speechEndMs,
      sentAt: this.now(),
      doneAt: undefined,
      // One try: a busy service is asked again, with retries, when the utterance ends.
      text: transcriber
        .transcribe(encodeWav(this.padToEnd(open)), {
          hints: nameHints(meeting.displayName),
          maxAttempts: 1,
        })
        .then(
          (text) => text,
          () => undefined,
        ),
    };
    state.early = early;
    void early.text.then((text) => {
      early.doneAt = this.now();
      const still = state.segmenter.peek();
      if (
        text === undefined ||
        state.early !== early ||
        still?.startMs !== early.startMs ||
        still.speechEndMs !== early.speechEndMs ||
        this.live.get(meeting.id) !== live
      ) {
        return;
      }
      meeting.addSegment({
        key: this.segmentKey(channel, open),
        speaker: this.speaker(live, channel),
        text,
        start: open.startMs / MS_PER_S,
        end: open.endMs / MS_PER_S,
        final: false,
      });
    });
  }

  /**
   * The open utterance with digital silence added until it is followed by the full
   * QUORUM_COMPANION_SILENCE_MS, the clip the utterance would be sent as once it ended. Whisper
   * given a clip that stops right after the last word tends to invent a continuation.
   */
  private padToEnd(open: OpenUtterance): Int16Array {
    const missingMs = this.opts.config.companionSilenceMs - open.trailingSilenceMs;
    if (missingMs <= 0) {
      return open.samples;
    }
    const pad = Math.round((missingMs * COMPANION_SAMPLE_RATE) / MS_PER_S);
    const out = new Int16Array(open.samples.length + pad);
    out.set(open.samples);
    return out;
  }

  private enqueue(
    meeting: Meeting,
    live: Live,
    channel: CompanionChannel,
    state: ChannelState,
    u: Utterance,
    endedAt: number,
  ): void {
    const held = state.early;
    const early =
      held && held.startMs === u.startMs && held.speechEndMs === u.speechEndMs ? held : undefined;
    state.early = undefined;
    const transcriber = this.opts.transcriber;
    if (!transcriber) {
      // Text-segment mode (QUORUM_COMPANION_TEXT_SEGMENTS): the companion sends the text itself
      // and mic audio arrives only to drive barge-in, so there is nothing to transcribe and
      // nothing was dropped.
      if (!this.untranscribedLogged) {
        this.untranscribedLogged = true;
        this.opts.log.debug("companion: no transcriber; audio utterances are not transcribed", {
          channel,
        });
      }
      return;
    }
    const speechReceivedAt = this.speechReceivedAt(state, u, endedAt);
    const speechAt = Number.isFinite(state.clockOffsetMs)
      ? state.clockOffsetMs + u.speechEndMs
      : speechReceivedAt;
    live.chain = live.chain.then(() =>
      this.transcribe(transcriber, meeting, live, channel, u, early, {
        speechAt,
        speechReceivedAt,
        endedAt,
      }),
    );
  }

  private async transcribe(
    transcriber: Transcriber,
    meeting: Meeting,
    live: Live,
    channel: CompanionChannel,
    u: Utterance,
    early: Early | undefined,
    at: { speechAt: number; speechReceivedAt: number; endedAt: number },
  ): Promise<void> {
    let text = early ? await early.text : undefined;
    let sttMs = early ? (early.doneAt ?? this.now()) - early.sentAt : 0;
    const reused = text !== undefined;
    if (text === undefined) {
      const sentAt = this.now();
      try {
        text = await transcriber.transcribe(encodeWav(u.samples), {
          hints: nameHints(meeting.displayName),
        });
      } catch (err) {
        this.opts.log.warn("companion: transcription failed; segment dropped", {
          meeting_id: meeting.id,
          error: String(err),
        });
        this.opts.metrics?.segmentDropped("companion");
        return;
      }
      sttMs = this.now() - sentAt;
    }
    const segment = meeting.addSegment({
      key: this.segmentKey(channel, u),
      speaker: this.speaker(live, channel),
      text,
      start: u.startMs / MS_PER_S,
      end: u.endMs / MS_PER_S,
      final: true,
    });
    if (!segment) {
      return;
    }
    const timing: SegmentTiming = {
      channel,
      clip_ms: Math.round(u.endMs - u.startMs),
      capture_ms: Math.max(0, Math.round(at.speechReceivedAt - at.speechAt)),
      endpoint_ms: Math.max(0, Math.round(at.endedAt - at.speechReceivedAt)),
      stt_ms: Math.round(sttMs),
      total_ms: Math.max(0, Math.round(this.now() - at.speechAt)),
      early: reused,
    };
    this.opts.log.info("companion: segment timing", { seq: segment.seq, ...timing });
  }

  /**
   * Lines for the companion window after `after`; fetching them marks them delivered. `tone` is
   * true once per listening tone asked for since the last fetch, while it is still fresh.
   */
  outbox(meeting: Meeting, after: number): CompanionOutbox {
    const live = this.live.get(meeting.id);
    if (!live) {
      throw new QuorumError("not_live", `the meeting is ${meeting.state}, not live`);
    }
    const now = this.now();
    live.polledAt = now;
    const tone = live.tone.take(now);
    const lines = live.outbox.filter((l) => l.seq > after);
    const last = lines.at(-1);
    if (last && last.seq > live.readSeq) {
      live.readSeq = last.seq;
    }
    const first = live.outbox.at(0);
    const out: CompanionOutbox = {
      lines,
      next_seq: last ? last.seq : Math.max(after, 0),
      first_seq: first ? first.seq : live.outboxSeq + 1,
      tone,
    };
    const speech = live.speech;
    if (speech && !speech.fetched) {
      speech.fetched = true;
      out.speech = speech.clip;
    }
    // A cancelled clip is delivered once, like the tone: the companion stops it if it is playing
    // and ignores the field if it never fetched the clip.
    if (live.cancelClipId !== undefined) {
      out.cancel_speech = live.cancelClipId;
      live.cancelClipId = undefined;
    }
    return out;
  }

  /**
   * The companion's report on clip `id`: `played` settles its say, `failed` makes it answer
   * platform_unavailable. Returns false for an id that is not the clip in progress (already
   * settled, timed out, or never fetched).
   */
  speechReport(meeting: Meeting, id: number, status: SpeechStatus, reason?: string): boolean {
    const live = this.live.get(meeting.id);
    if (!live) {
      throw new QuorumError("not_live", `the meeting is ${meeting.state}, not live`);
    }
    const speech = live.speech;
    if (!speech || !speech.fetched || speech.clip.id !== id) {
      return false;
    }
    speech.settle(
      status === "played"
        ? undefined
        : new QuorumError("platform_unavailable", `the line was not spoken: ${reason || "failed"}`),
    );
    return true;
  }

  /**
   * Barge-in: a person started talking, so stop speaking. Every say in progress (the clip handed
   * over and those queued behind it) resolves with `cancelled: true`. A clip the companion already
   * fetched is named in the next outbox fetch as `cancel_speech` so it stops playing; one not
   * fetched yet is withdrawn, and queued says are never synthesized. Returns how many says were
   * cancelled; 0 when nothing was being said. Never throws.
   */
  async cancelSpeech(meeting: Meeting): Promise<number> {
    const live = this.live.get(meeting.id);
    if (!live || meeting.state !== "live" || live.saysInFlight === 0) {
      return 0;
    }
    const cancelled = live.saysInFlight;
    live.sayGeneration += 1;
    const speech = live.speech;
    if (speech) {
      if (speech.fetched) {
        live.cancelClipId = speech.clip.id;
      }
      speech.settle("cancelled");
    }
    this.opts.log.info("companion: speech cancelled (barge-in)", {
      cancelled,
      ...(speech?.fetched ? { clip_id: speech.clip.id } : {}),
    });
    return cancelled;
  }

  /** Whether the companion fetched its outbox within QUORUM_COMPANION_CONNECTED_MS. */
  private companionConnected(live: Live, now: number): boolean {
    return (
      live.polledAt !== undefined && now - live.polledAt <= this.opts.config.companionConnectedMs
    );
  }

  /**
   * Arms the staleness watchdog (QUORUM_COMPANION_WATCHDOG_S, 0 off): while the companion keeps
   * fetching its outbox nothing happens, however quiet the room; a window that has not fetched
   * for the whole window - a page that closed, slept or lost the network, which fires no event
   * the adapter otherwise sees - is dead, and `checkWatchdog` fails the meeting.
   */
  private armWatchdog(meeting: Meeting, live: Live): void {
    const s = this.opts.config.companionWatchdogS;
    if (live.watchdog || s <= 0) return;
    // Tick at half the window so a death is caught within one window of being observed.
    const intervalMs = Math.max(1, Math.floor((s * MS_PER_S) / 2));
    const timer = setInterval(() => this.checkWatchdog(meeting, live), intervalMs);
    timer.unref();
    live.watchdog = timer;
  }

  private clearWatchdog(live: Live): void {
    if (live.watchdog) clearInterval(live.watchdog);
    live.watchdog = undefined;
  }

  /**
   * One watchdog tick: a companion that fetched at least once is dead after the whole window
   * without a fetch; one that never fetched at all after the join is the same signal on twice
   * the fuse, because a slow-opening page is not a dead one. A quiet room never trips this:
   * speech is not the signal, outbox fetches are.
   */
  private checkWatchdog(meeting: Meeting, live: Live): void {
    if (this.live.get(meeting.id) !== live || meeting.terminal) {
      this.clearWatchdog(live);
      return;
    }
    const windowMs = this.opts.config.companionWatchdogS * MS_PER_S;
    const now = this.now();
    const deadFor = live.polledAt === undefined ? live.joinedAt : live.polledAt;
    const fuseMs = live.polledAt === undefined ? 2 * windowMs : windowMs;
    if (now - deadFor < fuseMs) {
      return;
    }
    this.failCompanion(meeting, live);
  }

  /**
   * The watchdog found the companion window dead. Warns once naming the meeting, settles what
   * was in flight, and moves the meeting to failed (companion_lost), so hive can surface it and
   * re-invite instead of a meeting pretending to be live. Never throws.
   */
  private failCompanion(meeting: Meeting, live: Live): void {
    this.clearWatchdog(live);
    if (this.live.get(meeting.id) !== live || meeting.terminal) return;
    this.opts.metrics?.companionWatchdogFired();
    live.tone.expire(this.now());
    this.dropSpeech(live);
    this.live.delete(meeting.id);
    meeting.setState("failed", "companion_lost");
    this.opts.log.warn("companion: meeting failed, the companion window stopped fetching", {
      meeting_id: meeting.id,
      window_s: this.opts.config.companionWatchdogS,
      fetched: live.polledAt !== undefined,
    });
  }

  /** Settles a clip still in progress when the meeting goes away. */
  private dropSpeech(live: Live): void {
    live.speech?.settle(new QuorumError("not_live", "the meeting ended before the line played"));
  }

  /**
   * Asks the companion to play the listening tone. Played (true) only while the companion is
   * connected, i.e. it fetched its outbox within QUORUM_COMPANION_CONNECTED_MS; dropped (false)
   * when it is not, when a tone is already waiting to be fetched, or while a spoken line is in
   * progress. Never waits and never throws.
   */
  async tone(meeting: Meeting): Promise<boolean> {
    const live = this.live.get(meeting.id);
    if (!live || meeting.state !== "live") {
      return false;
    }
    const now = this.now();
    live.tone.expire(now);
    if (live.speech || live.tone.pending) {
      return false;
    }
    if (!this.companionConnected(live, now)) {
      live.tone.drop("the companion is not fetching its outbox", now);
      return false;
    }
    live.tone.ask(now);
    return true;
  }

  async leave(meeting: Meeting): Promise<void> {
    const live = this.live.get(meeting.id);
    if (live) {
      this.clearWatchdog(live);
      for (const [channel, state] of live.channels) {
        const u = state.segmenter.flush();
        if (u) {
          this.enqueue(meeting, live, channel, state, u, this.now());
        }
      }
      await live.chain;
      live.tone.expire(this.now());
      this.dropSpeech(live);
      this.live.delete(meeting.id);
    }
    meeting.setState("ended", "left");
  }

  async refresh(): Promise<void> {
    // The companion's own requests are the live feed; there is nothing upstream to poll.
  }

  /**
   * Queues a line for the companion window. With `confirm`, waits until the companion fetched it
   * (`confirmed`) or the confirm timeout passed (`unconfirmed`); without it answers `unconfirmed`.
   */
  async chat(meeting: Meeting, text: string, opts?: ChatOptions): Promise<ChatOutcome> {
    const live = this.liveFor(meeting);
    const { config } = this.opts;
    live.outboxSeq += 1;
    const seq = live.outboxSeq;
    live.outbox.push({ seq, text, at: new Date().toISOString() });
    if (live.outbox.length > config.companionOutboxMax) {
      const evicted = live.outbox.shift();
      if (evicted) {
        this.opts.metrics?.companionOutboxEvicted();
        const from = live.outboxEvictedFirst ?? evicted.seq;
        live.outboxEvictedFirst = from;
        live.outboxEvictedLast = evicted.seq;
        const now = this.now();
        if (live.outboxWarnAt === undefined || now - live.outboxWarnAt >= OUTBOX_WARN_INTERVAL_MS) {
          live.outboxWarnAt = now;
          this.opts.log.warn("companion: chat outbox full; evicting oldest lines", {
            evicted_from_seq: from,
            evicted_to_seq: evicted.seq,
            evicted: evicted.seq - from + 1,
            kept: config.companionOutboxMax,
          });
          live.outboxEvictedFirst = undefined;
          live.outboxEvictedLast = undefined;
        }
      }
    }
    if (!opts?.confirm) {
      return { delivery: "unconfirmed" };
    }
    const deadline = Date.now() + config.chatConfirmTimeoutMs;
    while (live.readSeq < seq) {
      if (Date.now() >= deadline) {
        return { delivery: "unconfirmed" };
      }
      await sleep(config.chatConfirmPollMs);
    }
    return { delivery: "confirmed" };
  }

  /**
   * Speaks a line through the companion, only for a meeting joined with speech_allowed (else
   * platform_unavailable, as before). Lines run one after another; each resolves once the
   * companion reports its clip played.
   */
  async say(meeting: Meeting, text: string, opts?: SayOptions): Promise<SayOutcome> {
    const live = this.liveFor(meeting);
    if (!live.speechAllowed) {
      throw new QuorumError(
        "platform_unavailable",
        "the meeting was joined without speech_allowed; replies stay in the companion window",
      );
    }
    const tts = this.opts.tts;
    if (!tts) {
      throw new QuorumError(
        "platform_unavailable",
        "QUORUM_TTS_URL is not set, so companion meetings cannot speak",
      );
    }
    // With confirm:false the caller resolves once the line is synthesized and queued in the
    // companion's outbox; the chain still settles when the companion reports it played, so
    // ordering and leave's drain keep their meaning. A speak that fails before the queue point
    // (synthesis error, meeting left) rejects the caller the same as it always did.
    // A say cancelled by a barge-in before it was queued resolves the caller with its outcome.
    let queued: () => void = () => {};
    let earlyDone: (out: SayOutcome) => void = () => {};
    let earlyFail: (err: unknown) => void = () => {};
    let answered = false;
    const early =
      opts?.confirm === false
        ? new Promise<SayOutcome>((resolve, reject) => {
            queued = () => {
              answered = true;
              resolve({});
            };
            earlyDone = (out) => {
              answered = true;
              resolve(out);
            };
            earlyFail = reject;
          })
        : undefined;
    const generation = live.sayGeneration;
    live.saysInFlight += 1;
    const speakNext = (): Promise<SayOutcome> =>
      this.speak(meeting, live, tts, text, generation, queued);
    const turn = live.sayChain.then(speakNext).finally(() => {
      live.saysInFlight -= 1;
    });
    live.sayChain = turn.catch(() => undefined);
    if (early) {
      void turn.then(
        (out) => {
          earlyDone(out);
        },
        (err: unknown) => {
          if (answered) {
            // The caller already got queued:true, so nobody can be answered; log and count it.
            this.opts.log.warn("companion: a queued line failed after it was handed over", {
              meeting_id: meeting.id,
              error: String(err),
            });
            this.opts.metrics?.sayDeliveryFailed("playback_error");
          }
          earlyFail(err);
        },
      );
      return early;
    }
    return turn;
  }

  private async speak(
    meeting: Meeting,
    live: Live,
    tts: TtsClient,
    text: string,
    generation: number,
    queued?: () => void,
  ): Promise<SayOutcome> {
    if (this.live.get(meeting.id) !== live) {
      throw new QuorumError("not_live", `the meeting is ${meeting.state}, not live`);
    }
    if (live.sayGeneration !== generation) {
      // Queued behind a line a barge-in stopped: never synthesized, never handed over.
      return { cancelled: true };
    }
    if (!this.companionConnected(live, this.now())) {
      throw new QuorumError(
        "platform_unavailable",
        "the companion is not fetching its outbox, so nobody would hear the line",
      );
    }
    const { config } = this.opts;
    const startedAt = Date.now();
    const pcm = await tts.synthesize(text, meeting.voiceId ?? config.ttsVoice);
    const synthMs = Date.now() - startedAt;
    if (this.live.get(meeting.id) !== live) {
      throw new QuorumError("not_live", `the meeting is ${meeting.state}, not live`);
    }
    if (live.sayGeneration !== generation) {
      // A barge-in came while the line was being synthesized: it is never handed over.
      return { cancelled: true, synthMs };
    }
    const samples = new Int16Array(Math.floor(pcm.length / BYTES_PER_SAMPLE));
    for (let i = 0; i < samples.length; i++) {
      samples[i] = pcm.readInt16LE(i * BYTES_PER_SAMPLE);
    }
    const durationMs = Math.round((samples.length / TTS_SAMPLE_RATE) * MS_PER_S);
    live.speechSeq += 1;
    const clip: OutboxSpeech = {
      id: live.speechSeq,
      text,
      audio: encodeWav(samples, TTS_SAMPLE_RATE).toString("base64"),
      duration_ms: durationMs,
    };
    return new Promise<SayOutcome>((resolve, reject) => {
      const pending: PendingSpeech = {
        clip,
        fetched: false,
        settle: (end) => {
          clearTimeout(fetchTimer);
          clearTimeout(playTimer);
          if (live.speech === pending) {
            live.speech = undefined;
          }
          if (end === "cancelled") {
            // Not played to its end, so the clip's length is not what was heard.
            resolve({ synthMs, cancelled: true });
          } else if (end) {
            reject(end);
          } else {
            resolve({ durationMs, synthMs });
          }
        },
      };
      const fetchTimer = setTimeout(() => {
        if (!pending.fetched) {
          pending.settle(
            new QuorumError(
              "platform_unavailable",
              `the companion did not fetch the line within ${config.companionConnectedMs} ms`,
            ),
          );
        }
      }, config.companionConnectedMs);
      const playTimer = setTimeout(() => {
        pending.settle(
          new QuorumError(
            "upstream_error",
            `the companion did not report the line played within ${config.sayConfirmTimeoutMs} ms`,
          ),
        );
      }, config.sayConfirmTimeoutMs);
      live.speech = pending;
      queued?.();
    });
  }

  /**
   * Unlike leave, the queued audio is not transcribed first: the caller is erasing, so nothing
   * more is published. The meeting is still ended, because meeting.delete forgets it right after
   * and relies on the adapter for the terminal `state` event a consumer on the shared /events
   * stream needs in order to see the meeting go.
   */
  async erase(meeting: Meeting): Promise<void> {
    const live = this.live.get(meeting.id);
    if (live) {
      this.clearWatchdog(live);
      live.tone.expire(this.now());
      this.dropSpeech(live);
    }
    this.live.delete(meeting.id);
    if (!meeting.terminal) {
      meeting.setState("ended", "deleted");
    }
  }

  async close(): Promise<void> {
    for (const live of this.live.values()) {
      this.clearWatchdog(live);
      this.dropSpeech(live);
    }
    this.live.clear();
  }
}
