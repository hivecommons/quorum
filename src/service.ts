import type { ChatOutcome, PlatformAdapter } from "./adapter.js";
import type { Config } from "./config.js";
import {
  BLOCKED_MESSAGE,
  LOBBY_TIMEOUT_MESSAGE,
  QuorumError,
  success,
  toFailure,
  type ToolResult,
  errorText,
} from "./errors.js";
import type { Logger } from "./log.js";
import {
  Meeting,
  type ChatLine,
  type MeetingState,
  type Person,
  type Platform,
  type Registry,
  type Segment,
  transcriptEvictLogger,
} from "./meeting.js";
import type { Metrics } from "./metrics.js";
import { parseScheduleAt, type ScheduledJoin, type Scheduler } from "./schedule.js";
import { parseMeetingUrl } from "./urls.js";

/** At most one unconfirmed-chat warn per platform per window: a closed chat misses every line. */
const UNCONFIRMED_CHAT_WARN_INTERVAL_MS = 60_000;

/**
 * The contract tools (docs/contract.md section 1) over the platform adapters. Every method
 * validates its arguments, never throws, and returns `{ok:true,...}` or `{ok:false,error}`.
 */

const DISPLAY_NAME_MAX_CHARS = 100;
const VOICE_ID_MAX_CHARS = 100;
const SNOWFLAKE = /^\d{5,25}$/;

type Args = Record<string, unknown>;

function asArgs(raw: unknown): Args {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new QuorumError("invalid_argument", "arguments must be an object");
  }
  return raw as Args;
}

function requireString(args: Args, name: string): string {
  const v = args[name];
  if (typeof v !== "string" || !v.trim()) {
    throw new QuorumError("invalid_argument", `${name} must be a non-empty string`);
  }
  return v.trim();
}

function optionalString(args: Args, name: string): string | undefined {
  const v = args[name];
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof v !== "string") {
    throw new QuorumError("invalid_argument", `${name} must be a string`);
  }
  return v.trim() || undefined;
}

function optionalBool(args: Args, name: string): boolean | undefined {
  const v = args[name];
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof v !== "boolean") {
    throw new QuorumError("invalid_argument", `${name} must be a boolean`);
  }
  return v;
}

function boundedText(args: Args, max: number): string {
  const text = requireString(args, "text");
  if (text.length > max) {
    throw new QuorumError(
      "invalid_argument",
      `text is ${text.length} characters; the limit is ${max}`,
    );
  }
  return text;
}

export interface QuorumOptions {
  config: Config;
  registry: Registry;
  adapters: Partial<Record<Platform, PlatformAdapter>>;
  log: Logger;
  scheduler: Scheduler;
  metrics?: Metrics | undefined;
}

/** The `say` tool's result (docs/contract.md). */
export interface SayResult {
  queued: true;
  duration_ms?: number;
  first_audio_ms?: number;
  synth_ms?: number;
  cached?: boolean;
  /** Additive in contract v1.x: the line was stopped or dropped by say.cancel (barge-in). */
  cancelled?: true;
}

/** One row of `meeting.list`'s result: a meeting quorum holds that has not ended. */
export interface MeetingSummary {
  meeting_id: string;
  platform: Platform;
  state: MeetingState;
  /** Present on a meeting a scheduled join created or returned. */
  schedule_id?: string;
}

export class Quorum {
  /**
   * Meetings whose join notice was already posted (or attempted): one notice per meeting,
   * however often the meeting re-reaches live or a consumer re-joins it.
   */
  private readonly noticed = new WeakSet<Meeting>();
  /** When each platform's last unconfirmed-chat warn was written. */
  private readonly unconfirmedChatWarnedAt = new Map<Platform, number>();

  constructor(private readonly opts: QuorumOptions) {
    // The join notice (#240): the moment a meeting first goes live is the earliest a chat line
    // can reach it, and it is the same moment on every platform, so one hook covers them all.
    this.opts.registry.onEvent((e) => {
      if (e.type === "state" && e.state === "live") {
        void this.postJoinNotice(e.meeting_id);
      }
    });
  }

  get registry(): Registry {
    return this.opts.registry;
  }

  /**
   * Posts the join notice (QUORUM_JOIN_NOTICE, default DEFAULT_JOIN_NOTICE) in the meeting chat
   * the first time a meeting goes live: the notice floor any consumer inherits, so a standalone
   * operator's participants are told an agent transcribes even when no hive exists to say it.
   * Never part of a tool result: best effort, logged either way, and never re-posted. The
   * companion is exempt — no bot joins anything, and the desktop app's own consent prompt is the
   * meeting's consent gate (docs/contract.md, "Companion audio").
   */
  private async postJoinNotice(meetingId: string): Promise<void> {
    const text = this.opts.config.joinNotice;
    if (!text) {
      return;
    }
    const m = this.opts.registry.get(meetingId);
    if (!m || m.platform === "companion" || this.noticed.has(m)) {
      return;
    }
    this.noticed.add(m);
    try {
      const out = await this.adapter(m.platform).chat(m, text, { confirm: true });
      if (out.delivery === "confirmed") {
        this.opts.log.info("join notice posted", { meeting_id: m.id, platform: m.platform });
      } else {
        this.opts.log.warn("join notice not confirmed by the platform", {
          meeting_id: m.id,
          platform: m.platform,
        });
      }
    } catch (err) {
      this.opts.log.warn("join notice not posted", {
        meeting_id: m.id,
        platform: m.platform,
        error: err instanceof QuorumError ? err.code : String(err),
      });
    }
  }

  private async run<T extends object>(fn: () => Promise<T>): Promise<ToolResult<T>> {
    try {
      return success(await fn());
    } catch (err) {
      if (!(err instanceof QuorumError)) {
        this.opts.log.error("tool failed", { error: String(err) });
      }
      return toFailure(err);
    }
  }

  private adapter(platform: Platform): PlatformAdapter {
    const a = this.opts.adapters[platform];
    if (!a) {
      throw new QuorumError("platform_unavailable", `${platform} is not configured in this quorum`);
    }
    return a;
  }

  private meeting(args: Args): Meeting {
    const id = requireString(args, "meeting_id");
    const m = this.opts.registry.get(id);
    if (!m) {
      throw new QuorumError("not_found", `no meeting ${id}`);
    }
    return m;
  }

  private requireLive(m: Meeting): void {
    if (m.state === "live") {
      return;
    }
    if (m.state === "blocked") {
      throw new QuorumError("blocked", BLOCKED_MESSAGE);
    }
    if (m.state === "failed" && m.reason === "lobby_timeout") {
      throw new QuorumError("lobby_timeout", LOBBY_TIMEOUT_MESSAGE);
    }
    throw new QuorumError("not_live", `the meeting is ${m.state}, not live`);
  }

  /** The after_seq cursor transcript.read and chat.read share, 0 when absent. */
  private afterSeq(args: Args): number {
    const after = args.after_seq;
    if (
      after !== undefined &&
      after !== null &&
      (typeof after !== "number" || !Number.isInteger(after) || after < 0)
    ) {
      throw new QuorumError("invalid_argument", "after_seq must be a non-negative integer");
    }
    return typeof after === "number" ? after : 0;
  }

  /**
   * Parses and validates meeting.join's arguments and resolves the meeting to join. Shared by
   * meeting.join (which goes on to join) and meeting.schedule (which validates now, at scheduling
   * time, and joins later): a bad url, a missing display_name or an unconfigured platform fails a
   * schedule when it is made, not when it fires.
   */
  private prepareJoin(args: Args): {
    m: { meeting: Meeting; created: boolean; extra: Record<string, string> };
    displayName: string;
    voice: boolean;
    voiceId: string | undefined;
    speechAllowed: boolean;
  } {
    const platformArg = optionalString(args, "platform");
    const voice = optionalBool(args, "voice") ?? this.opts.config.vexaVoiceDefault;
    const displayName = optionalString(args, "display_name") ?? "";
    if (displayName.length > DISPLAY_NAME_MAX_CHARS) {
      throw new QuorumError(
        "invalid_argument",
        `display_name is longer than ${DISPLAY_NAME_MAX_CHARS} characters`,
      );
    }
    const speechAllowed = optionalBool(args, "speech_allowed") ?? false;
    const voiceId = optionalString(args, "voice_id");
    if (voiceId !== undefined && voiceId.length > VOICE_ID_MAX_CHARS) {
      throw new QuorumError(
        "invalid_argument",
        `voice_id is longer than ${VOICE_ID_MAX_CHARS} characters`,
      );
    }
    const m =
      platformArg === "discord"
        ? this.discordMeeting(args, displayName)
        : platformArg === "companion"
          ? this.companionMeeting(args, displayName)
          : this.urlMeeting(args, platformArg, displayName);
    return { m, displayName, voice, voiceId, speechAllowed };
  }

  join(
    raw: unknown,
    scheduleId?: string,
  ): Promise<ToolResult<{ meeting_id: string; platform: Platform; state: MeetingState }>> {
    return this.run(async () => {
      const { m, displayName, voice, voiceId, speechAllowed } = this.prepareJoin(asArgs(raw));
      if (!m.created) {
        if (scheduleId && !m.meeting.scheduleId) {
          m.meeting.scheduleId = scheduleId;
        }
        return { meeting_id: m.meeting.id, platform: m.meeting.platform, state: m.meeting.state };
      }
      // An approved /hive join request is already registered: it must not count against itself.
      const active = this.opts.registry
        .all()
        .filter((x) => !x.terminal && x.id !== m.meeting.id).length;
      if (active >= this.opts.config.maxMeetings) {
        throw new QuorumError(
          "rate_limited",
          `at most ${this.opts.config.maxMeetings} meetings may be active at once (QUORUM_MAX_MEETINGS)`,
        );
      }
      const meeting = m.meeting;
      if (scheduleId) {
        // Set before the meeting is registered, so every state event carries the schedule id.
        meeting.scheduleId = scheduleId;
      }
      meeting.voice = voice;
      meeting.voiceId = voiceId;
      const adapter = this.adapter(meeting.platform);
      if (!this.opts.registry.get(meeting.id)) {
        this.opts.registry.add(meeting);
      }
      try {
        await adapter.join(meeting, {
          displayName,
          voice,
          ...(voiceId ? { voiceId } : {}),
          ...(speechAllowed ? { speechAllowed } : {}),
          ...m.extra,
        });
      } catch (err) {
        // Tool errors go back to the caller only; log join failures so quorum's own log names them.
        this.opts.log.warn("meeting.join failed", {
          meeting_id: meeting.id,
          platform: meeting.platform,
          code: err instanceof QuorumError ? err.code : "join_error",
          error: errorText(err),
        });
        meeting.setState("failed", err instanceof QuorumError ? err.code : "join_error", {
          message: errorText(err),
        });
        this.opts.registry.remove(meeting.id);
        throw err;
      }
      return { meeting_id: meeting.id, platform: meeting.platform, state: meeting.state };
    });
  }

  /**
   * meeting.schedule: the same arguments as meeting.join plus `at`, an ISO-8601 time with an
   * explicit UTC offset. The join arguments are validated now; at the time given, the scheduler
   * runs the ordinary join path and raises the schedule's state events.
   */
  schedule(raw: unknown): Promise<ToolResult<{ schedule_id: string; at_ms: number }>> {
    return this.run(async () => {
      const args = asArgs(raw);
      const atMs = parseScheduleAt(requireString(args, "at"));
      const joinArgs: Args = { ...args };
      delete joinArgs.at;
      this.prepareJoin(joinArgs);
      const s = this.opts.scheduler.add(atMs, joinArgs);
      return { schedule_id: s.schedule_id, at_ms: s.at_ms };
    });
  }

  /** schedule.list: the scheduled joins still pending, earliest first. */
  scheduleList(): Promise<ToolResult<{ schedules: ScheduledJoin[] }>> {
    return this.run(async () => ({ schedules: this.opts.scheduler.list() }));
  }

  /** schedule.cancel: drops a pending scheduled join; not_found once it has fired. */
  scheduleCancel(raw: unknown): Promise<ToolResult<{ cancelled: true }>> {
    return this.run(async () => {
      const id = requireString(asArgs(raw), "schedule_id");
      if (!this.opts.scheduler.cancel(id)) {
        throw new QuorumError("not_found", `no pending scheduled join ${id}`);
      }
      return { cancelled: true as const };
    });
  }

  /**
   * A new Meeting with its transcript buffer's overflow wired to the log (#259) through the
   * shared transcriptEvictLogger, so a consumer that stopped tracking the discussion is
   * distinguishable from a quiet meeting.
   */
  private newMeeting(platform: Platform, displayName: string): Meeting {
    const meeting: Meeting = new Meeting({
      platform,
      displayName,
      bufferSize: this.opts.config.transcriptBuffer,
      log: this.opts.log,
      onEvict: transcriptEvictLogger(
        this.opts.log,
        () => meeting.id,
        this.opts.config.transcriptBuffer,
      ),
    });
    return meeting;
  }

  private urlMeeting(
    args: Args,
    platformArg: string | undefined,
    displayName: string,
  ): { meeting: Meeting; created: boolean; extra: Record<string, string> } {
    const url = requireString(args, "url");
    if (!displayName) {
      throw new QuorumError("invalid_argument", "display_name must be a non-empty string");
    }
    const parsed = parseMeetingUrl(url, {
      zoomHostedDomains: this.opts.config.zoomHostedDomains,
    });
    if (platformArg && platformArg !== parsed.platform) {
      throw new QuorumError(
        "invalid_argument",
        `url is a ${parsed.platform} link, not ${platformArg}`,
      );
    }
    this.adapter(parsed.platform);
    const existing = this.opts.registry.findActive(
      (x) => x.platform === parsed.platform && x.nativeId === parsed.nativeId,
    );
    if (existing) {
      return { meeting: existing, created: false, extra: {} };
    }
    const meeting = this.newMeeting(parsed.platform, displayName);
    meeting.nativeId = parsed.nativeId;
    const extra: Record<string, string> = {};
    if (parsed.passcode) extra.passcode = parsed.passcode;
    if (parsed.meetingUrl) extra.meetingUrl = parsed.meetingUrl;
    if (parsed.teamsBaseHost) extra.teamsBaseHost = parsed.teamsBaseHost;
    return { meeting, created: true, extra };
  }

  /** A companion meeting is new on every join: the companion app starts one per call. */
  private companionMeeting(
    args: Args,
    displayName: string,
  ): { meeting: Meeting; created: boolean; extra: Record<string, string> } {
    const hostName = optionalString(args, "host_name");
    if (hostName !== undefined && hostName.length > DISPLAY_NAME_MAX_CHARS) {
      throw new QuorumError(
        "invalid_argument",
        `host_name is longer than ${DISPLAY_NAME_MAX_CHARS} characters`,
      );
    }
    this.adapter("companion");
    const meeting = this.newMeeting("companion", displayName);
    return { meeting, created: true, extra: hostName ? { hostName } : {} };
  }

  private discordMeeting(
    args: Args,
    displayName: string,
  ): { meeting: Meeting; created: boolean; extra: Record<string, string> } {
    const guildId = requireString(args, "guild_id");
    const channelId = requireString(args, "channel_id");
    if (!SNOWFLAKE.test(guildId) || !SNOWFLAKE.test(channelId)) {
      throw new QuorumError(
        "invalid_argument",
        "guild_id and channel_id must be Discord snowflake ids",
      );
    }
    this.adapter("discord");
    const existing = this.opts.registry.findActive(
      (x) => x.platform === "discord" && x.guildId === guildId && x.channelId === channelId,
    );
    if (existing && existing.state !== "requested") {
      return { meeting: existing, created: false, extra: {} };
    }
    // A pending /hive join request for this channel: approving it keeps its meeting_id.
    const meeting = existing ?? this.newMeeting("discord", displayName);
    meeting.guildId = guildId;
    meeting.channelId = channelId;
    return { meeting, created: true, extra: {} };
  }

  leave(raw: unknown): Promise<ToolResult<{ state: MeetingState }>> {
    return this.run(async () => {
      const m = this.meeting(asArgs(raw));
      if (!m.terminal) {
        await this.adapter(m.platform).leave(m);
      }
      return { state: m.state };
    });
  }

  status(raw: unknown): Promise<ToolResult<{ state: MeetingState; participants: Person[] }>> {
    return this.run(async () => {
      const m = this.meeting(asArgs(raw));
      if (!m.terminal) {
        try {
          await this.adapter(m.platform).refresh(m);
        } catch (err) {
          // The error is swallowed on purpose: the tool still answers from the live feed, so the
          // warn is the only record of the stale read — it must name the meeting it belongs to.
          this.opts.log.warn("status refresh failed; answering from the live feed", {
            meeting_id: m.id,
            platform: m.platform,
            error: String(err),
          });
        }
      }
      return { state: m.state, participants: m.participants };
    });
  }

  readTranscript(
    raw: unknown,
  ): Promise<ToolResult<{ segments: Segment[]; next_seq: number; truncated?: true }>> {
    return this.run(async () => {
      const args = asArgs(raw);
      const m = this.meeting(args);
      return m.readSegments(this.afterSeq(args));
    });
  }

  /**
   * meeting.list: every meeting quorum holds that has not ended, oldest first — the same
   * meetings whose current state the unfiltered /events stream opens with, so a consumer that
   * lost the stream (or restarted) can find its meetings again.
   */
  meetingList(): Promise<ToolResult<{ meetings: MeetingSummary[] }>> {
    return this.run(async () => ({
      meetings: this.opts.registry
        .all()
        .filter((m) => !m.terminal)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((m) => ({
          meeting_id: m.id,
          platform: m.platform,
          state: m.state,
          ...(m.scheduleId ? { schedule_id: m.scheduleId } : {}),
        })),
    }));
  }

  /**
   * chat.read: the meeting's chat lines after a cursor, mirroring transcript.read, so a consumer
   * that had no SSE stream open still sees what people typed. Works on an ended meeting while
   * quorum still holds it, like transcript.read.
   */
  chatRead(
    raw: unknown,
  ): Promise<ToolResult<{ lines: ChatLine[]; next_seq: number; truncated?: true }>> {
    return this.run(async () => {
      const args = asArgs(raw);
      const m = this.meeting(args);
      return m.readChat(this.afterSeq(args));
    });
  }

  private warnUnconfirmedChat(m: Meeting): void {
    const now = Date.now();
    const last = this.unconfirmedChatWarnedAt.get(m.platform);
    if (last !== undefined && now - last < UNCONFIRMED_CHAT_WARN_INTERVAL_MS) {
      return;
    }
    this.unconfirmedChatWarnedAt.set(m.platform, now);
    this.opts.log.warn("chat line not confirmed by the platform", {
      meeting_id: m.id,
      platform: m.platform,
    });
  }

  chatPost(
    raw: unknown,
  ): Promise<
    ToolResult<{ posted_at: string; delivery: ChatOutcome["delivery"]; message_id?: string }>
  > {
    return this.run(async () => {
      const args = asArgs(raw);
      const m = this.meeting(args);
      const text = boundedText(args, this.opts.config.chatMaxChars);
      const confirm = optionalBool(args, "confirm") ?? false;
      this.requireLive(m);
      const outcome = await this.adapter(m.platform).chat(m, text, { confirm });
      this.opts.metrics?.chatLine(m.platform, outcome.delivery);
      // Without confirm nothing was verified, so only a confirmed send that missed is news.
      if (confirm && outcome.delivery === "unconfirmed") {
        this.warnUnconfirmedChat(m);
      }
      return {
        posted_at: new Date().toISOString(),
        delivery: outcome.delivery,
        ...(outcome.messageId === undefined ? {} : { message_id: outcome.messageId }),
      };
    });
  }

  /**
   * Edits a line `chat.post` posted (chat.edit). The platform must support editing; one that does
   * not (Vexa, the companion) answers platform_unavailable and the caller keeps its static line.
   */
  chatEdit(raw: unknown): Promise<ToolResult<{ edited: true }>> {
    return this.run(async () => {
      const args = asArgs(raw);
      const m = this.meeting(args);
      const messageId = requireString(args, "message_id");
      const text = boundedText(args, this.opts.config.chatMaxChars);
      this.requireLive(m);
      const adapter = this.adapter(m.platform);
      if (!adapter.edit) {
        throw new QuorumError(
          "platform_unavailable",
          `editing a chat line is not available on ${m.platform}`,
        );
      }
      await adapter.edit(m, messageId, text);
      return { edited: true as const };
    });
  }

  say(raw: unknown): Promise<ToolResult<SayResult>> {
    return this.run(async () => {
      const args = asArgs(raw);
      const m = this.meeting(args);
      const text = boundedText(args, this.opts.config.sayMaxChars);
      const confirm = optionalBool(args, "confirm") ?? true;
      this.requireLive(m);
      const out = await this.adapter(m.platform).say(m, text, { confirm });
      return {
        queued: true as const,
        ...(out.durationMs === undefined ? {} : { duration_ms: out.durationMs }),
        ...(out.firstAudioMs === undefined ? {} : { first_audio_ms: out.firstAudioMs }),
        ...(out.synthMs === undefined ? {} : { synth_ms: out.synthMs }),
        ...(out.cached === undefined ? {} : { cached: out.cached }),
        ...(out.cancelled ? { cancelled: true as const } : {}),
      };
    });
  }

  /**
   * Plays the listening tone, a short chime. Never waits for the sound and never queues behind
   * speech: {played:false} when it was dropped (speech in progress, no voice, or a platform
   * without a tone).
   */
  sayTone(raw: unknown): Promise<ToolResult<{ played: boolean }>> {
    return this.run(async () => {
      const m = this.meeting(asArgs(raw));
      this.requireLive(m);
      const adapter = this.adapter(m.platform);
      return { played: adapter.tone ? await adapter.tone(m) : false };
    });
  }

  /**
   * Barge-in: a person started talking, so the bot stops speaking. Stops the line playing and
   * drops the lines queued behind it; {cancelled:0} when nothing was being said or the platform
   * cannot stop its speech. The trigger a turn detector calls.
   */
  sayCancel(raw: unknown): Promise<ToolResult<{ cancelled: number }>> {
    return this.run(async () => {
      const m = this.meeting(asArgs(raw));
      this.requireLive(m);
      const adapter = this.adapter(m.platform);
      return { cancelled: adapter.cancelSpeech ? await adapter.cancelSpeech(m) : 0 };
    });
  }

  /** Gets fixed lines ready to be spoken at once; a platform that cannot answers queued 0. */
  sayPrewarm(raw: unknown): Promise<ToolResult<{ queued: number }>> {
    return this.run(async () => {
      const args = asArgs(raw);
      const m = this.meeting(args);
      const { sayMaxChars, sayPrewarmMaxLines } = this.opts.config;
      const texts = args.texts;
      if (
        !Array.isArray(texts) ||
        texts.length === 0 ||
        texts.length > sayPrewarmMaxLines ||
        !texts.every((t) => typeof t === "string" && t.trim() !== "" && t.length <= sayMaxChars)
      ) {
        throw new QuorumError(
          "invalid_argument",
          `texts must be 1 to ${sayPrewarmMaxLines} non-empty strings of at most ${sayMaxChars} characters`,
        );
      }
      this.requireLive(m);
      const adapter = this.adapter(m.platform);
      const lines = (texts as string[]).map((t) => t.trim());
      return { queued: adapter.prewarm ? await adapter.prewarm(m, lines) : 0 };
    });
  }

  delete(raw: unknown): Promise<ToolResult<{ deleted: true }>> {
    return this.run(async () => {
      const m = this.meeting(asArgs(raw));
      await this.adapter(m.platform).erase(m);
      m.clearTranscript();
      this.opts.registry.remove(m.id);
      return { deleted: true as const };
    });
  }
}
