import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import type { Logger } from "./log.js";
import type { VexaPlatform } from "./urls.js";

/** docs/contract.md section 1 shapes. */
export type MeetingState =
  "requested" | "joining" | "lobby" | "live" | "ended" | "failed" | "blocked";
export type Platform = VexaPlatform | "discord" | "companion";

export const TERMINAL_STATES: ReadonlySet<MeetingState> = new Set(["ended", "failed", "blocked"]);

export interface Person {
  id: string;
  name: string;
}

export interface Segment {
  meeting_id: string;
  seq: number;
  speaker: Person;
  text: string;
  start: number;
  end: number;
  final: boolean;
}

export type SegmentEvent = { type: "segment" } & Segment;

export interface ChatEvent {
  type: "chat";
  meeting_id: string;
  seq: number;
  author: Person;
  text: string;
  at: string;
}

export interface StateEvent {
  type: "state";
  meeting_id: string;
  state: MeetingState;
  reason?: string;
  message?: string;
  /** Present on `requested` events raised from a platform (Discord slash command). */
  platform?: Platform;
  guild_id?: string;
  channel_id?: string;
  requested_by?: Person;
  /** Present when a scheduled join (meeting.schedule) created or returned this meeting. */
  schedule_id?: string;
}

export type QuorumEvent = SegmentEvent | ChatEvent | StateEvent;

/** A chat line as `chat.read` returns it: the `chat` event without `type`. */
export type ChatLine = Omit<ChatEvent, "type">;

/**
 * A bounded transcript buffer overflowed and dropped its oldest entry (#259). Emitted on the
 * first eviction of each overflow episode, not per evicted entry, so a long overflow is one
 * signal. Nothing at or below `seq` is served by that buffer any more.
 */
export interface TranscriptEviction {
  /** Which buffer overflowed: the final segments `transcript.read` serves, or the SSE replay list. */
  buffer: "segments" | "replay";
  /** Seq of the entry the episode first dropped. */
  seq: number;
}

/**
 * The onEvict callback every Meeting construction site shares (#259), so the documented log line
 * fires no matter who created the meeting: the service for the meetings it creates, and the
 * Discord adapter for `/hive join` requests, whose meeting the service deliberately reuses once
 * approved. One info line per overflowing buffer per episode, naming the meeting and the seq the
 * drop started from.
 */
export function transcriptEvictLogger(
  log: Logger,
  meetingId: () => string,
  bufferSize: number,
): (eviction: TranscriptEviction) => void {
  return (eviction) => {
    log.info("transcript buffer overflow: oldest history dropped", {
      meeting_id: meetingId(),
      buffer: eviction.buffer,
      from_seq: eviction.seq,
      buffer_size: bufferSize,
    });
  };
}

/** A segment as an adapter hands it over, before quorum numbers it. */
export interface SegmentInput {
  /** Upstream identity of the utterance; a re-send with the same key updates it in place. */
  key: string;
  speaker: Person;
  text: string;
  start: number;
  end: number;
  final: boolean;
}

export interface ChatInput {
  author: Person;
  text: string;
  at: string;
}

const ID_BYTES = 9;

export function newMeetingId(): string {
  return "m_" + randomBytes(ID_BYTES).toString("base64url");
}

interface SeenSegment {
  text: string;
  final: boolean;
}

/**
 * One meeting as quorum tracks it: state, participants, and a bounded buffer of final segments.
 * Every segment and chat event gets the next value of one per-meeting monotonic `seq`.
 */
export class Meeting {
  readonly id: string;
  readonly platform: Platform;
  readonly createdAt = Date.now();
  state: MeetingState;
  reason: string | undefined;
  endedAt: number | undefined;
  displayName: string;
  voice = false;
  /** TTS voice from meeting.join voice_id: Discord's Kokoro voice, Vexa's per-speak voice. */
  voiceId: string | undefined;
  /** Vexa addressing, set for google_meet, teams and zoom. */
  nativeId: string | undefined;
  vexaId: number | undefined;
  /** Discord addressing. */
  guildId: string | undefined;
  channelId: string | undefined;
  /** The schedule that created (or returned) this meeting, on its state events (meeting.schedule). */
  scheduleId: string | undefined;

  private seq = 0;
  private readonly bufferSize: number;
  private readonly segments: { key: string; segment: Segment }[] = [];
  private readonly replay: QuorumEvent[] = [];
  private readonly seen = new Map<string, SeenSegment>();
  private readonly people = new Map<string, Person>();
  private readonly emitter = new EventEmitter();
  private readonly log: Logger | undefined;
  private readonly onEvict: ((eviction: TranscriptEviction) => void) | undefined;
  /** Highest final-segment seq evicted from the segments buffer; 0 when nothing was evicted. */
  private evictedSeq = 0;
  /** Highest chat-line seq evicted from the replay ring; 0 when no chat line was evicted. */
  private evictedChatSeq = 0;
  /** Whether each buffer is mid-overflow-episode (every add evicts while it stays full). */
  private evictingSegments = false;
  private evictingReplay = false;

  constructor(opts: {
    platform: Platform;
    state?: MeetingState;
    bufferSize: number;
    displayName?: string;
    id?: string;
    log?: Logger;
    /** Called on the first eviction of each buffer overflow episode (see TranscriptEviction). */
    onEvict?: (eviction: TranscriptEviction) => void;
  }) {
    this.id = opts.id ?? newMeetingId();
    this.platform = opts.platform;
    this.state = opts.state ?? "requested";
    this.bufferSize = opts.bufferSize;
    this.displayName = opts.displayName ?? "";
    this.log = opts.log;
    this.onEvict = opts.onEvict;
    this.emitter.setMaxListeners(0);
  }

  get terminal(): boolean {
    return TERMINAL_STATES.has(this.state);
  }

  get lastSeq(): number {
    return this.seq;
  }

  onEvent(listener: (e: QuorumEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  private emit(e: QuorumEvent): void {
    if (e.type !== "state") {
      this.replay.push(e);
      if (this.replay.length > this.bufferSize) {
        // The replay list only holds segment and chat events, so the evicted entry has a seq.
        const evicted = this.replay.shift() as SegmentEvent | ChatEvent;
        if (evicted.type === "chat") {
          this.evictedChatSeq = evicted.seq;
        }
        if (!this.evictingReplay) {
          this.evictingReplay = true;
          this.onEvict?.({ buffer: "replay", seq: evicted.seq });
        }
      } else {
        this.evictingReplay = false;
      }
    }
    this.emitter.emit("event", e);
  }

  /** Moves to `state`, emitting a state event when anything changed. Terminal states stick. */
  setState(state: MeetingState, reason?: string, extra?: Partial<StateEvent>): boolean {
    if (this.terminal && state !== this.state) {
      return false;
    }
    if (state === this.state && reason === this.reason && !extra) {
      return false;
    }
    this.state = state;
    this.reason = reason;
    if (this.terminal && this.endedAt === undefined) {
      this.endedAt = Date.now();
    }
    const event: StateEvent = {
      type: "state",
      meeting_id: this.id,
      state,
      ...(this.scheduleId ? { schedule_id: this.scheduleId } : {}),
      ...extra,
    };
    if (reason) {
      event.reason = reason;
    }
    this.log?.info("meeting state changed", {
      meeting_id: this.id,
      platform: this.platform,
      state,
      ...(reason ? { reason } : {}),
    });
    this.emit(event);
    return true;
  }

  addParticipant(p: Person): void {
    if (p.id && !this.people.has(p.id)) {
      this.people.set(p.id, p);
    }
  }

  removeParticipant(id: string): void {
    this.people.delete(id);
  }

  get participants(): Person[] {
    return [...this.people.values()];
  }

  /**
   * Records a segment. Identical re-sends are dropped, a draft never overwrites a final, and a
   * changed final replaces the earlier final in the buffer under a new seq.
   */
  addSegment(input: SegmentInput): Segment | undefined {
    const text = input.text.trim();
    if (!text) {
      return undefined;
    }
    const prev = this.seen.get(input.key);
    if (prev) {
      const stale = prev.final
        ? !input.final || prev.text === text
        : !input.final && prev.text === text;
      if (stale) {
        return undefined;
      }
    }
    this.seen.set(input.key, { text, final: input.final });
    this.addParticipant(input.speaker);
    this.seq += 1;
    const segment: Segment = {
      meeting_id: this.id,
      seq: this.seq,
      speaker: input.speaker,
      text,
      start: input.start,
      end: input.end,
      final: input.final,
    };
    if (input.final) {
      const idx = this.segments.findIndex((s) => s.key === input.key);
      if (idx >= 0) {
        this.segments.splice(idx, 1);
      }
      this.segments.push({ key: input.key, segment });
      if (this.segments.length > this.bufferSize) {
        const evicted = this.segments.shift() as { key: string; segment: Segment };
        this.evictedSeq = evicted.segment.seq;
        if (!this.evictingSegments) {
          this.evictingSegments = true;
          this.onEvict?.({ buffer: "segments", seq: evicted.segment.seq });
        }
      } else {
        this.evictingSegments = false;
      }
    }
    this.emit({ type: "segment", ...segment });
    return segment;
  }

  addChat(input: ChatInput): ChatEvent | undefined {
    const text = input.text.trim();
    if (!text) {
      return undefined;
    }
    this.addParticipant(input.author);
    this.seq += 1;
    const event: ChatEvent = {
      type: "chat",
      meeting_id: this.id,
      seq: this.seq,
      author: input.author,
      text,
      at: input.at,
    };
    this.emit(event);
    return event;
  }

  /**
   * Final segments with seq greater than afterSeq. next_seq is the cursor for the next call.
   * truncated is true when buffer eviction dropped final segments after afterSeq (#259), so a
   * reader telling a truncated history from a quiet meeting does not have to guess.
   */
  readSegments(afterSeq = 0): { segments: Segment[]; next_seq: number; truncated?: true } {
    const segments = this.segments.map((s) => s.segment).filter((s) => s.seq > afterSeq);
    const last = segments.at(-1);
    return {
      segments,
      next_seq: last ? last.seq : Math.max(afterSeq, 0),
      ...(this.evictedSeq > Math.max(afterSeq, 0) ? { truncated: true } : {}),
    };
  }

  /**
   * Chat lines with seq greater than afterSeq, oldest first, from the same bounded replay ring
   * the SSE stream replays from. next_seq is the cursor for the next call; chat lines share the
   * meeting's one seq counter with segments, so a cursor from readSegments also fits here.
   * truncated is true when the replay ring evicted chat lines after afterSeq, mirroring
   * readSegments (#259), so a reader can tell a truncated history from a quiet meeting.
   */
  readChat(afterSeq = 0): { lines: ChatLine[]; next_seq: number; truncated?: true } {
    const lines: ChatLine[] = [];
    for (const e of this.replay) {
      if (e.type === "chat" && e.seq > afterSeq) {
        lines.push({
          meeting_id: e.meeting_id,
          seq: e.seq,
          author: e.author,
          text: e.text,
          at: e.at,
        });
      }
    }
    const last = lines.at(-1);
    return {
      lines,
      next_seq: last ? last.seq : Math.max(afterSeq, 0),
      ...(this.evictedChatSeq > Math.max(afterSeq, 0) ? { truncated: true } : {}),
    };
  }

  /** Buffered segment and chat events after afterSeq, for SSE replay. */
  replayAfter(afterSeq: number): QuorumEvent[] {
    return this.replay.filter((e) => "seq" in e && e.seq > afterSeq);
  }

  /** Drops every transcript and chat line quorum holds for this meeting (meeting.delete). */
  clearTranscript(): void {
    this.segments.length = 0;
    this.replay.length = 0;
    this.seen.clear();
    this.evictedSeq = 0;
    this.evictedChatSeq = 0;
    this.evictingSegments = false;
    this.evictingReplay = false;
  }
}

/** All meetings this process knows about, plus a stream of every meeting's events. */
export class Registry {
  private readonly meetings = new Map<string, Meeting>();
  private readonly emitter = new EventEmitter();
  private readonly unsubscribers = new Map<string, () => void>();

  constructor(
    private readonly retentionMs: number,
    private readonly log?: Logger,
  ) {
    this.emitter.setMaxListeners(0);
  }

  add(m: Meeting): Meeting {
    this.meetings.set(m.id, m);
    this.unsubscribers.set(
      m.id,
      m.onEvent((e) => this.emitter.emit("event", e)),
    );
    return m;
  }

  get(id: string): Meeting | undefined {
    return this.meetings.get(id);
  }

  remove(id: string): void {
    this.unsubscribers.get(id)?.();
    this.unsubscribers.delete(id);
    if (this.meetings.delete(id)) {
      this.emitter.emit("removed", id);
    }
  }

  onRemoved(listener: (id: string) => void): () => void {
    this.emitter.on("removed", listener);
    return () => this.emitter.off("removed", listener);
  }

  all(): Meeting[] {
    return [...this.meetings.values()];
  }

  /** The newest non-terminal meeting matching the predicate. */
  findActive(pred: (m: Meeting) => boolean): Meeting | undefined {
    return this.all()
      .filter((m) => !m.terminal && pred(m))
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  onEvent(listener: (e: QuorumEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  /**
   * Raises an event on the shared stream, as a meeting would. For the scheduler's schedule-keyed
   * state events (a scheduled join that failed at fire time), which have no meeting to emit them.
   */
  emit(e: QuorumEvent): void {
    this.emitter.emit("event", e);
  }

  /**
   * Forgets terminal meetings that ended longer ago than the retention window. How many were
   * forgotten is logged at debug level, so the passage of meetings leaves a trace in the logs.
   */
  sweep(now = Date.now()): number {
    let removed = 0;
    for (const m of this.all()) {
      if (m.endedAt !== undefined && now - m.endedAt > this.retentionMs) {
        this.remove(m.id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.log?.debug("meeting retention sweep", { removed });
    }
    return removed;
  }
}
