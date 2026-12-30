import type {
  ChatDelivery,
  ChatOptions,
  ChatOutcome,
  JoinArgs,
  PlatformAdapter,
  SayOptions,
  SayOutcome,
} from "../adapter.js";
import { DEFAULTS } from "../config.js";
import { BLOCKED_MESSAGE, LOBBY_TIMEOUT_MESSAGE, QuorumError } from "../errors.js";
import type { Logger } from "../log.js";
import type { Meeting, MeetingState, Registry } from "../meeting.js";
import type { Metrics } from "../metrics.js";
import { sendListeningTone } from "./tone.js";
import {
  VexaHttpError,
  VEXA_STATUS,
  type CreateBotRequest,
  type SpeakRecord,
  type VexaClient,
  type VexaMeeting,
} from "./client.js";
import type { VexaFrame, VexaStream } from "./stream.js";
import { sleep, waitUpTo } from "../sleep.js";

/**
 * Google Meet, Teams and Zoom through Vexa. Joins with `POST /bots`, follows the meeting on the
 * gateway `/ws`, and normalizes Vexa frames into contract segments, chat and state events.
 */

const MS_PER_S = 1000;

/** Completion reasons that mean the platform refused a guest bot (contract state `blocked`). */
const BLOCKED_REASONS = new Set(["platform_join_refused", "auth_session_missing"]);
const LOBBY_TIMEOUT_REASONS = new Set(["awaiting_admission_timeout"]);
const TERMINAL_VEXA = new Set(["completed", "failed"]);

export interface MappedState {
  state: MeetingState;
  reason?: string;
}

/**
 * The message the two states that mean the meeting would not take the bot carry on their state
 * event (the contract's state events hold a human-readable `message` next to their `reason`):
 * both name the companion alternative, so a client following `/events` sees the same pointer
 * the `blocked` / `lobby_timeout` tool errors give, not a dead end (#236).
 */
function refusalMessage(mapped: MappedState): { message: string } | undefined {
  if (mapped.state === "blocked") {
    return { message: BLOCKED_MESSAGE };
  }
  if (mapped.state === "failed" && mapped.reason === "lobby_timeout") {
    return { message: LOBBY_TIMEOUT_MESSAGE };
  }
  return undefined;
}

/** Vexa MeetingStatus (plus completion_reason / failure_stage) to the contract state. */
export function mapVexaStatus(
  status: string,
  completionReason?: string | null,
  failureStage?: string | null,
): MappedState {
  const reason = completionReason ?? undefined;
  switch (status) {
    case "requested":
    case "scheduled":
      return { state: "requested" };
    case "joining":
      return { state: "joining" };
    case "awaiting_admission":
      return { state: "lobby" };
    case "needs_help":
    case "needs_human_help":
      return { state: "lobby", reason: "needs_help" };
    case "active":
      return { state: "live" };
    case "stopping":
      return { state: "ended", reason: "stopping" };
    case "completed":
    case "failed": {
      if (reason && BLOCKED_REASONS.has(reason)) {
        return { state: "blocked", reason };
      }
      if (reason && LOBBY_TIMEOUT_REASONS.has(reason)) {
        return { state: "failed", reason: "lobby_timeout" };
      }
      if (status === "completed") {
        return reason ? { state: "ended", reason } : { state: "ended" };
      }
      const why = reason ?? (failureStage ? `failed_while_${failureStage}` : undefined);
      return why ? { state: "failed", reason: why } : { state: "failed" };
    }
    default:
      return { state: "joining", reason: status };
  }
}

interface VexaSegment {
  segment_id?: unknown;
  speaker?: unknown;
  text?: unknown;
  start?: unknown;
  end?: unknown;
  start_time?: unknown;
  end_time?: unknown;
  completed?: unknown;
  source?: unknown;
  absolute_start_time?: unknown;
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function person(name: unknown): { id: string; name: string } {
  const n = str(name)?.trim() || "unknown";
  return { id: n, name: n };
}

/** A seconds value at or above this is an epoch time rather than a session offset (Vexa chat.py). */
const EPOCH_THRESHOLD_S = 1_000_000_000;

/** Epoch milliseconds of a chat segment, derived the way Vexa derives chat_message.timestamp. */
export function chatTimestamp(seg: VexaSegment): number | undefined {
  const start = typeof seg.start === "number" ? seg.start : undefined;
  if (start !== undefined && start >= EPOCH_THRESHOLD_S) {
    return Math.round(start * MS_PER_S);
  }
  const abs = Date.parse(str(seg.absolute_start_time) ?? "");
  return Number.isNaN(abs) ? undefined : abs;
}

export interface VexaAdapterOptions {
  client: VexaClient;
  stream: VexaStream;
  registry: Registry;
  log: Logger;
  metrics?: Metrics | undefined;
  lobbyTimeoutS: number;
  echoWindowS: number;
  /** How long a confirmed chat.post waits for the bot's verdict (QUORUM_CHAT_CONFIRM_TIMEOUT_MS). */
  chatConfirmTimeoutMs?: number;
  /** Interval between delivery-record reads while waiting (QUORUM_CHAT_CONFIRM_POLL_MS). */
  chatConfirmPollMs?: number;
  /** How long a say waits for the bot to finish the line (QUORUM_SAY_CONFIRM_TIMEOUT_MS). */
  sayConfirmTimeoutMs?: number;
  /** How often a line's playback record is read (QUORUM_SAY_POLL_MS). */
  sayPollMs?: number;
  /** Longest a leave waits for speech and chat on their way (QUORUM_LEAVE_DRAIN_TIMEOUT_MS). */
  leaveDrainTimeoutMs?: number;
  /** Delay before the one retry of a reconnect resync (QUORUM_VEXA_RESYNC_RETRY_MS). */
  resyncRetryMs?: number;
}

/** Delivery-record statuses Vexa answers for one chat send (meeting-api chat_delivery.py). */
const CHAT_QUEUED = "queued";
const CHAT_POSTED = "posted";
const CHAT_FAILED = "failed";

/** Playback-record statuses Vexa answers for one spoken line. */
const SPEAK_SPOKEN = "spoken";
const SPEAK_FAILED = "failed";
const SPEAK_PENDING = new Set(["queued", "speaking"]);

/** A non-negative whole number of milliseconds, or undefined. */
function durationOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
}

/**
 * The reserved line the bot plays as its listening tone instead of synthesizing it. The bot's
 * trigger is BOT_LISTENING_TONE_TRIGGER (hivecommons/vexa listening-tone.ts, default
 * "[[listening-tone]]"); deploy/base/values.yaml sets runtime.listeningToneTrigger to this
 * exact line, and test/deploy-pins.test.ts keeps the two equal. It rides the existing speak
 * route, so no contract changes; it is never a word a person would have said to be spoken.
 */
export const LISTENING_TONE_TEXT = "[[hive:listening-tone]]";

/** The bot's reason on a line its `speak_stop` dropped or stopped before any audio. */
const SPEAK_STOPPED = "stopped";

/** One say on its way through a meeting's queue, as barge-in (say.cancel) sees it. */
interface VexaLine {
  /** The line went to the bot: only the stop route can end it now. */
  sent: boolean;
  /** say.cancel dropped it before it was sent, or the bot was told to stop it. */
  cancelled: boolean;
  /** Answers the say's caller `{cancelled: true}`; a no-op once the caller has its answer. */
  settle: () => void;
}

/** The meeting reference a frame carries: platform and native id, else Vexa's numeric id. */
export interface FrameMeetingRef {
  platform?: string;
  nativeId?: string;
  vexaId?: number;
}

/**
 * Reads the meeting reference out of a frame the way every consumer of the /ws stream must: the
 * nested `meeting` object first, each field falling back to the frame's own copy. Shared by the
 * adapter's routing and the join probe so the two cannot drift apart on what a frame names.
 */
export function frameMeetingRef(frame: VexaFrame): FrameMeetingRef {
  const ref = (frame.meeting ?? {}) as Record<string, unknown>;
  const vexaId = Number(ref.id ?? frame.meeting_id);
  return {
    platform: str(ref.platform) ?? str(frame.platform),
    nativeId: str(ref.native_id) ?? str(frame.native) ?? str(frame.native_meeting_id),
    ...(Number.isFinite(vexaId) ? { vexaId } : {}),
  };
}

/**
 * The transcript segments a frame carries, with their finality; `[]` for frames that carry none.
 * A `transcript` frame batches `confirmed` and `pending` segments; a standalone
 * `transcription_segment` frame is one segment. Shared by the adapter and the join probe.
 */
export function frameSegments(frame: VexaFrame): { seg: VexaSegment; final: boolean }[] {
  if (frame.type === "transcript") {
    const confirmed = Array.isArray(frame.confirmed) ? (frame.confirmed as VexaSegment[]) : [];
    const pending = Array.isArray(frame.pending) ? (frame.pending as VexaSegment[]) : [];
    return [
      ...confirmed.map((seg) => ({ seg, final: true })),
      ...pending.map((seg) => ({ seg, final: false })),
    ];
  }
  if (frame.type === "transcription_segment") {
    return [{ seg: frame as VexaSegment, final: frame.completed !== false }];
  }
  return [];
}

/** The join every consumer sends to `POST /bots`; the adapter's `meeting.join` and the probe alike. */
export interface JoinBotSpec {
  platform: string;
  nativeId: string;
  botName: string;
  /**
   * The bot's own admission bound in **milliseconds**: Vexa resolves it into the invocation's
   * `waitingRoomTimeout`, which the bot consumes as `waitingRoomTimeoutMs` (join-driver.ts), so a
   * lobby-stuck bot leaves on its own after this long.
   */
  lobbyTimeoutMs: number;
  passcode?: string;
  meetingUrl?: string;
  teamsBaseHost?: string;
  /** Ask for the voice agent (the adapter's `voice` join argument). */
  voice?: boolean;
}

/** Builds the `POST /bots` body, so the probe exercises byte-for-byte the join meetings depend on. */
export function buildCreateBotRequest(spec: JoinBotSpec): CreateBotRequest {
  return {
    platform: spec.platform,
    native_meeting_id: spec.nativeId,
    bot_name: spec.botName,
    recording_enabled: false,
    automatic_leave: { max_wait_for_admission: spec.lobbyTimeoutMs },
    ...(spec.voice ? { voice_agent_enabled: true } : {}),
    ...(spec.passcode ? { passcode: spec.passcode } : {}),
    ...(spec.meetingUrl ? { meeting_url: spec.meetingUrl } : {}),
    ...(spec.teamsBaseHost ? { teams_base_host: spec.teamsBaseHost } : {}),
  };
}

export class VexaAdapter implements PlatformAdapter {
  private readonly echoes = new Map<string, number>();
  private readonly chatSeen = new WeakMap<Meeting, Set<string>>();
  /** Each meeting's last queued say, settled either way: the next say starts after it. */
  private readonly sayQueues = new WeakMap<Meeting, Promise<void>>();
  /** Lines being said per meeting, from the request until it settles (the tone yields to them). */
  private readonly saysInFlight = new WeakMap<Meeting, number>();
  /** Lines being said per meeting, until their playback settles: what say.cancel can stop. */
  private readonly lines = new WeakMap<Meeting, Set<VexaLine>>();
  /** The last chat line sent without waiting for its delivery, so a leave can wait for it. */
  private readonly lastChat = new WeakMap<Meeting, { requestId: string; text: string }>();

  /** Meetings erase was asked for: a join still in flight erases the row it then creates. */
  private readonly erased = new WeakSet<Meeting>();

  constructor(private readonly opts: VexaAdapterOptions) {
    opts.stream.on("frame", (f: VexaFrame) => {
      void this.onFrame(f).catch((err: unknown) =>
        opts.log.warn("vexa frame handling failed", { error: String(err) }),
      );
    });
    opts.stream.on("open", () => {
      for (const m of this.live()) {
        void this.resync(m);
      }
    });
  }

  private live(): Meeting[] {
    return this.opts.registry.all().filter((m) => m.nativeId !== undefined && !m.terminal);
  }

  async join(meeting: Meeting, args: JoinArgs): Promise<void> {
    const nativeId = meeting.nativeId as string;
    const body = buildCreateBotRequest({
      platform: meeting.platform,
      nativeId,
      botName: args.displayName,
      lobbyTimeoutMs: this.opts.lobbyTimeoutS * MS_PER_S,
      ...(args.voice ? { voice: true } : {}),
      ...(args.passcode ? { passcode: args.passcode } : {}),
      ...(args.meetingUrl ? { meetingUrl: args.meetingUrl } : {}),
      ...(args.teamsBaseHost ? { teamsBaseHost: args.teamsBaseHost } : {}),
    });
    let row: VexaMeeting | undefined;
    try {
      row = await this.opts.client.createBot(body);
    } catch (err) {
      if (err instanceof VexaHttpError && err.status === VEXA_STATUS.HTTP_CONFLICT) {
        row = await this.adoptRunning(meeting);
        if (!row) {
          throw new QuorumError("upstream_error", err.message);
        }
      } else {
        throw err;
      }
    }
    // The meeting was left (or deleted) while the join was in flight, and it connects nothing,
    // like the Discord adapter's "left while the channel was being looked up".
    if (meeting.terminal) {
      await this.discardJoinedBot(meeting, row);
      return;
    }
    meeting.vexaId = row.id;
    this.opts.stream.subscribe(meeting.platform, nativeId);
    await this.applyStatus(meeting, row.status, row);
  }

  /**
   * The join of a meeting that ended in flight: leave already answered 404 for its stop because
   * the bot did not exist yet. Stop it now, or it stays in the call with no tool able to end it,
   * since leave on a terminal meeting is a no-op (#367). A deleted meeting's row is erased too:
   * delete ran before there was one. Both routes go by platform and native id, so neither is
   * sent when a later join of the same link is live: the bot and the row are now that meeting's.
   */
  private async discardJoinedBot(meeting: Meeting, row: VexaMeeting): Promise<void> {
    const where = {
      platform: meeting.platform,
      native_meeting_id: meeting.nativeId,
      meeting_id: meeting.id,
    };
    if (this.usedByAnother(meeting)) {
      if (this.erased.has(meeting)) {
        this.opts.log.warn(
          "vexa: a deleted meeting's link was joined again, not erasing it",
          where,
        );
      }
      return;
    }
    meeting.vexaId = row.id;
    try {
      await this.stopBot(meeting);
    } catch (err) {
      this.opts.log.warn("vexa: could not stop the bot of a meeting that ended while joining", {
        ...where,
        error: String(err),
      });
    }
    // Read after the stop: a delete may arrive while it is in flight.
    if (this.erased.has(meeting) && !this.usedByAnother(meeting)) {
      try {
        await this.deleteUpstream(meeting);
      } catch (err) {
        this.opts.log.warn("vexa: could not erase a meeting that was deleted while joining", {
          ...where,
          error: String(err),
        });
      }
    }
  }

  /** Whether another live meeting uses this meeting's link. */
  private usedByAnother(meeting: Meeting): boolean {
    return this.live().some(
      (m) => m !== meeting && m.platform === meeting.platform && m.nativeId === meeting.nativeId,
    );
  }

  /** On 409 (a bot already runs for this meeting) adopt that bot instead of failing. */
  private async adoptRunning(meeting: Meeting): Promise<VexaMeeting | undefined> {
    const rows = await this.opts.client.listBots(meeting.platform);
    return rows.find(
      (r) => r.native_meeting_id === meeting.nativeId && !TERMINAL_VEXA.has(r.status),
    );
  }

  /**
   * Waits, at most QUORUM_LEAVE_DRAIN_TIMEOUT_MS, for the lines already on their way: the say
   * queue (each say settles once the bot spoke it) and the last chat line's delivery. Without it
   * the bot leaves before a last "Leaving now." is posted or heard.
   */
  private async drainBeforeLeave(meeting: Meeting): Promise<void> {
    const waitMs = this.opts.leaveDrainTimeoutMs ?? DEFAULTS.leaveDrainTimeoutMs;
    if (waitMs <= 0) {
      return;
    }
    const pending: Promise<unknown>[] = [];
    const says = this.sayQueues.get(meeting);
    if (says) {
      pending.push(says);
    }
    const chat = this.lastChat.get(meeting);
    if (chat) {
      this.lastChat.delete(meeting);
      // chat.post already answered `unconfirmed`, so this is the only place a failure shows.
      pending.push(
        this.awaitChatDelivery(meeting, chat.requestId, chat.text).catch((err: unknown) => {
          this.opts.log.warn("vexa: the last chat line was not posted before leaving", {
            meeting_id: meeting.id,
            error: String(err),
          });
        }),
      );
    }
    if (pending.length === 0) {
      return;
    }
    if (!(await waitUpTo(Promise.all(pending), waitMs))) {
      this.opts.log.warn("leave did not wait for pending speech or chat to finish", {
        meeting_id: meeting.id,
        platform: meeting.platform,
        waited_ms: waitMs,
      });
    }
  }

  async leave(meeting: Meeting): Promise<void> {
    await this.drainBeforeLeave(meeting);
    // The meeting may have ended while this waited: its state and reason stand.
    if (meeting.terminal) {
      return;
    }
    await this.stopBot(meeting);
    meeting.setState("ended", "left");
    this.release(meeting);
  }

  /**
   * Stops the meeting's bot (`DELETE /bots/...`); a 404 means it was already gone and is not
   * an error. Leave and a join whose meeting ended while it was in flight share this stop.
   */
  private async stopBot(meeting: Meeting): Promise<void> {
    try {
      await this.opts.client.stopBot(meeting.platform, meeting.nativeId as string);
    } catch (err) {
      if (!(err instanceof VexaHttpError && err.status === VEXA_STATUS.HTTP_NOT_FOUND)) {
        throw err;
      }
    }
  }

  /** The live feed is authoritative while connected; only a disconnected feed needs a REST read. */
  async refresh(meeting: Meeting): Promise<void> {
    if (!this.opts.stream.connected) {
      await this.sync(meeting);
    }
  }

  private async sync(meeting: Meeting): Promise<void> {
    if (meeting.terminal) {
      return;
    }
    const row = await this.findRow(meeting);
    if (row) {
      await this.applyStatus(meeting, row.status, row);
    }
  }

  /**
   * The reconnect resync: one retry, then a warn that names the meeting. This read is the only
   * thing that moves a meeting which ended while the feed was down out of its stale state —
   * nothing reconciles it later — so a single failed `listBots` right after a reconnect is worth
   * one more try, and giving up must leave a line in the log instead of silence.
   */
  private async resync(meeting: Meeting): Promise<void> {
    const retryMs = this.opts.resyncRetryMs ?? DEFAULTS.vexaResyncRetryMs;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.sync(meeting);
        // Names the meeting and the state the read left, like the failure warn below. The e2e
        // suites wait on this line for the resync to have landed instead of sleeping (#537).
        this.opts.log.debug("vexa: resync applied", {
          platform: meeting.platform,
          native_meeting_id: meeting.nativeId,
          meeting_id: meeting.id,
          state: meeting.state,
        });
        return;
      } catch (err) {
        if (attempt > 1) {
          if (!meeting.terminal) {
            this.opts.log.warn("vexa: resync failed", {
              platform: meeting.platform,
              native_meeting_id: meeting.nativeId,
              meeting_id: meeting.id,
              error: String(err),
            });
            this.opts.metrics?.vexaResyncFailed();
          }
          return;
        }
        await sleep(retryMs);
      }
    }
  }

  private async findRow(meeting: Meeting): Promise<VexaMeeting | undefined> {
    const rows = await this.opts.client.listBots(meeting.platform);
    return (
      rows.find((r) => meeting.vexaId !== undefined && r.id === meeting.vexaId) ??
      rows.find((r) => r.native_meeting_id === meeting.nativeId)
    );
  }

  async chat(meeting: Meeting, text: string, opts: ChatOptions = {}): Promise<ChatOutcome> {
    let requestId: string | undefined;
    try {
      const r = await this.opts.client.postChat(meeting.platform, meeting.nativeId as string, text);
      requestId = typeof r.request_id === "string" && r.request_id ? r.request_id : undefined;
    } catch (err) {
      throw this.liveActError(err, "chat");
    }
    this.echoes.set(text.trim(), Date.now());
    if (!requestId) {
      return { delivery: "unconfirmed" };
    }
    if (!opts.confirm) {
      this.lastChat.set(meeting, { requestId, text });
      return { delivery: "unconfirmed" };
    }
    this.lastChat.delete(meeting);
    // Vexa's request id is not a message id, and it has no edit route: no message_id is reported.
    return { delivery: await this.awaitChatDelivery(meeting, requestId, text) };
  }

  /**
   * Reads the send's delivery record until the bot settles it. `posted` is confirmed; `failed`
   * throws platform_unavailable with the bot's reason (for example `no_composer` when the meeting
   * chat is not open to the bot); no verdict in time, or a Vexa without the status route, is
   * `unconfirmed`.
   */
  private async awaitChatDelivery(
    meeting: Meeting,
    requestId: string,
    line: string,
  ): Promise<ChatDelivery> {
    const deadline = Date.now() + (this.opts.chatConfirmTimeoutMs ?? DEFAULTS.chatConfirmTimeoutMs);
    const pollMs = this.opts.chatConfirmPollMs ?? DEFAULTS.chatConfirmPollMs;
    for (;;) {
      let rec: { status?: string; reason?: string };
      try {
        rec = await this.opts.client.chatStatus(
          meeting.platform,
          meeting.nativeId as string,
          requestId,
        );
      } catch (err) {
        this.opts.log.warn("chat delivery could not be read", {
          meeting_id: meeting.id,
          error: String(err),
        });
        return "unconfirmed";
      }
      if (rec.status === CHAT_POSTED) {
        return "confirmed";
      }
      if (rec.status === CHAT_FAILED) {
        this.echoes.delete(line.trim());
        throw new QuorumError(
          "platform_unavailable",
          `the chat line was not posted: ${rec.reason || "unknown"}`,
        );
      }
      if (rec.status !== CHAT_QUEUED || Date.now() + pollMs > deadline) {
        return "unconfirmed";
      }
      await sleep(pollMs);
    }
  }

  /**
   * Speaks one line, strictly after the meeting's previous line has finished: each say waits for
   * the one before it to settle (spoken, failed, or no verdict in time) before it is sent.
   *
   * With `confirm: false` the caller's promise resolves at the line's first audio instead of its
   * end, so a caller streaming a reply sentence by sentence can send the next line while this
   * one speaks. The say queue, the in-flight count and meeting.leave's drain still follow each
   * line's full playback in both modes.
   *
   * say.cancel (cancelSpeech) answers the caller `{cancelled: true}` at once; the queue still
   * follows the stopped line until the bot settles it, so the next line never overlaps it.
   */
  say(meeting: Meeting, text: string, opts?: SayOptions): Promise<SayOutcome> {
    const early = opts?.confirm === false;
    const prev = this.sayQueues.get(meeting) ?? Promise.resolve();
    this.saysInFlight.set(meeting, (this.saysInFlight.get(meeting) ?? 0) + 1);
    let settle: () => void = () => {};
    const stopped = new Promise<SayOutcome>((resolve) => {
      settle = () => resolve({ cancelled: true });
    });
    const line: VexaLine = { sent: false, cancelled: false, settle };
    const lines = this.lines.get(meeting) ?? new Set<VexaLine>();
    this.lines.set(meeting, lines);
    lines.add(line);
    const run = prev.then(() => this.speakOne(meeting, text, early, line));
    // Full playback, both modes: this is what orders the next line, gates the tone and drains.
    const playback = run.then(
      (line) => line.playback,
      () => undefined,
    );
    const settled = (): void => {
      this.saysInFlight.set(meeting, (this.saysInFlight.get(meeting) ?? 1) - 1);
      lines.delete(line);
    };
    void playback.then(settled, settled);
    this.sayQueues.set(
      meeting,
      playback.then(
        () => undefined,
        () => undefined,
      ),
    );
    return Promise.race([run.then((one) => one.caller), stopped]);
  }

  /**
   * Barge-in (say.cancel): a person started talking, so the bot stops speaking. Lines not sent
   * to the bot yet are dropped here and never sent; for lines the bot already has, quorum calls
   * the stop route (`DELETE …/speak`), which stops the line playing and drops the bot's queue.
   * Each say it cut short answers `{cancelled: true}`. Returns how many lines were stopped or
   * dropped. Best effort, like the tone: when the stop cannot be delivered (a Vexa without the
   * route, no bot listening, an upstream error) it is logged, the bot's lines play on and only
   * the lines dropped here are counted.
   */
  async cancelSpeech(meeting: Meeting): Promise<number> {
    const live = [...(this.lines.get(meeting) ?? [])].filter((l) => !l.cancelled);
    const waiting = live.filter((l) => !l.sent);
    const sent = live.filter((l) => l.sent);
    for (const l of waiting) {
      l.cancelled = true;
      l.settle();
    }
    let stopped = 0;
    if (sent.length > 0) {
      try {
        const r = await this.opts.client.stopSpeaking(meeting.platform, meeting.nativeId as string);
        if (r.bots === 0) {
          this.opts.log.warn("speech not stopped: no bot was listening for the stop", {
            meeting_id: meeting.id,
          });
        } else {
          for (const l of sent) {
            l.cancelled = true;
            l.settle();
          }
          stopped = sent.length;
        }
      } catch (err) {
        this.opts.log.warn("speech not stopped", { meeting_id: meeting.id, error: String(err) });
      }
    }
    const cancelled = waiting.length + stopped;
    if (cancelled > 0) {
      this.opts.log.info("vexa: speech cancelled (barge-in)", {
        meeting_id: meeting.id,
        cancelled,
      });
    }
    return cancelled;
  }

  /**
   * Asks the bot to play the listening tone. Dropped (false) with no request when the meeting has
   * no voice or a line is being said: the tone never queues behind speech. The bot plays it at
   * once from a pre-rendered clip and drops it itself when its audio is busy; this does not wait
   * for the sound, and a failed request is dropped, never thrown.
   */
  async tone(meeting: Meeting): Promise<boolean> {
    if (!meeting.voice || (this.saysInFlight.get(meeting) ?? 0) > 0) {
      return false;
    }
    const { platform, nativeId } = meeting;
    return sendListeningTone(this.opts, () =>
      this.opts.client.speak(platform, nativeId as string, LISTENING_TONE_TEXT),
    );
  }

  /** One line's two views: what the say caller waits for, and when playback is really over. */
  private async speakOne(
    meeting: Meeting,
    text: string,
    early: boolean,
    line: VexaLine,
  ): Promise<{ caller: Promise<SayOutcome>; playback: Promise<void> }> {
    if (!meeting.voice) {
      throw new QuorumError(
        "platform_unavailable",
        "the bot joined without voice; join with voice:true to speak",
      );
    }
    if (line.cancelled) {
      // Queued behind a line a barge-in stopped: never sent to the bot.
      return { caller: Promise.resolve({ cancelled: true }), playback: Promise.resolve() };
    }
    line.sent = true;
    const startedAt = Date.now();
    let r: { request_id?: string; duration_ms?: number };
    try {
      r = await this.opts.client.speak(
        meeting.platform,
        meeting.nativeId as string,
        text,
        meeting.voiceId,
      );
    } catch (err) {
      if (
        err instanceof VexaHttpError &&
        (err.status === VEXA_STATUS.HTTP_NOT_FOUND || err.status === VEXA_STATUS.HTTP_CONFLICT)
      ) {
        throw new QuorumError("platform_unavailable", `speak is not available: ${err.detail}`);
      }
      throw err;
    }
    const requestId = typeof r.request_id === "string" && r.request_id ? r.request_id : undefined;
    const queuedDuration = durationOf(r.duration_ms);
    if (!requestId) {
      const out = queuedDuration === undefined ? {} : { durationMs: queuedDuration };
      return { caller: Promise.resolve(out), playback: Promise.resolve() };
    }
    // With early, the caller's promise is settled from inside the polling loop at the line's
    // first audio; the loop itself always runs to the line's end for the queue and the drain.
    let earlyDone: (out: SayOutcome) => void = () => {};
    let earlyFail: (err: unknown) => void = () => {};
    const caller = early
      ? new Promise<SayOutcome>((resolve, reject) => {
          earlyDone = resolve;
          earlyFail = reject;
        })
      : null;
    const spoken = this.awaitSpoken(
      meeting,
      line,
      requestId,
      queuedDuration,
      startedAt,
      earlyDone,
      earlyFail,
    );
    return {
      caller: caller ?? spoken,
      playback: spoken.then(
        () => undefined,
        () => undefined,
      ),
    };
  }

  /**
   * Reads the line's playback record until the bot settles it. `spoken` resolves with its
   * duration; `failed` throws platform_unavailable naming the bot's reason (for example
   * `mic_muted`), except a line the bot stopped (reason `stopped`, or any failure of a line
   * say.cancel stopped), which resolves `{cancelled: true}`; no verdict in time, or a Vexa without
   * the status route, resolves with what the send itself said.
   */
  private async awaitSpoken(
    meeting: Meeting,
    line: VexaLine,
    requestId: string,
    queuedDuration: number | undefined,
    startedAt: number,
    earlyDone?: (out: SayOutcome) => void,
    earlyFail?: (err: unknown) => void,
  ): Promise<SayOutcome> {
    const fallback = queuedDuration === undefined ? {} : { durationMs: queuedDuration };
    const deadline = Date.now() + (this.opts.sayConfirmTimeoutMs ?? DEFAULTS.sayConfirmTimeoutMs);
    const pollMs = this.opts.sayPollMs ?? DEFAULTS.sayPollMs;
    // When the bot does not report first audio, the first read that shows the line `speaking`
    // (or already spoken) stands in for it, late by at most one poll.
    let seenSpeakingMs: number | undefined;
    // With an early caller: settles it exactly once, at first audio or at the final outcome.
    let earlySettled = false;
    const early = (out: SayOutcome): void => {
      if (earlyDone && !earlySettled) {
        earlySettled = true;
        earlyDone(out);
      }
    };
    for (;;) {
      let rec: SpeakRecord;
      try {
        rec = await this.opts.client.speakStatus(
          meeting.platform,
          meeting.nativeId as string,
          requestId,
        );
      } catch (err) {
        if (!(err instanceof VexaHttpError && err.status === VEXA_STATUS.HTTP_NOT_FOUND)) {
          this.opts.log.warn("speech playback could not be read", {
            meeting_id: meeting.id,
            request_id: requestId,
            error: String(err),
          });
        }
        early(fallback);
        return fallback;
      }
      const duration = durationOf(rec.duration_ms) ?? queuedDuration;
      if (
        seenSpeakingMs === undefined &&
        (rec.status === "speaking" || rec.status === SPEAK_SPOKEN)
      ) {
        seenSpeakingMs = Date.now() - startedAt;
        // First audio: hand an early caller what is known, then keep watching to the end.
        early({
          ...(duration === undefined ? {} : { durationMs: duration }),
          firstAudioMs: seenSpeakingMs,
        });
      }
      if (rec.status === SPEAK_SPOKEN) {
        const firstAudioMs = durationOf(rec.first_audio_ms) ?? seenSpeakingMs;
        const synthMs = durationOf(rec.synth_ms);
        const out = {
          ...(duration === undefined ? {} : { durationMs: duration }),
          ...(firstAudioMs === undefined ? {} : { firstAudioMs }),
          ...(synthMs === undefined ? {} : { synthMs }),
          ...(typeof rec.cached === "boolean" ? { cached: rec.cached } : {}),
        };
        early(out);
        return out;
      }
      if (rec.status === SPEAK_FAILED && (line.cancelled || rec.reason === SPEAK_STOPPED)) {
        // The bot dropped or stopped the line on a speak_stop: a barge-in, not a failure.
        const out = { cancelled: true };
        early(out);
        return out;
      }
      if (rec.status === SPEAK_FAILED) {
        const err = new QuorumError(
          "platform_unavailable",
          `the line was not spoken: ${rec.reason || "unknown"}`,
        );
        if (earlySettled) {
          // The caller was already told the line was on its way; the queue swallows this.
          this.opts.log.warn("a queued line failed after its first audio", {
            meeting_id: meeting.id,
            error: String(err),
          });
        } else if (earlyFail) {
          earlySettled = true;
          earlyFail(err);
        }
        throw err;
      }
      if (!SPEAK_PENDING.has(rec.status ?? "") || Date.now() + pollMs > deadline) {
        const out = duration === undefined ? {} : { durationMs: duration };
        early(out);
        return out;
      }
      await sleep(pollMs);
    }
  }

  /** chat/speak errors: 409 means the bot is not admitted; a 422 naming the platform means unsupported. */
  private liveActError(err: unknown, what: string): unknown {
    if (!(err instanceof VexaHttpError)) {
      return err;
    }
    if (err.status === VEXA_STATUS.HTTP_CONFLICT) {
      return new QuorumError("not_live", `the bot is not in the meeting: ${err.detail}`);
    }
    if (err.status === VEXA_STATUS.HTTP_NOT_FOUND) {
      if (/^not found$/i.test(err.detail)) {
        return new QuorumError("platform_unavailable", `${what} is not served by this Vexa`);
      }
      return new QuorumError("not_live", `the bot is not in the meeting: ${err.detail}`);
    }
    if (
      err.status === VEXA_STATUS.HTTP_UNPROCESSABLE &&
      /cannot be sent|not supported|unsupported/i.test(err.detail)
    ) {
      return new QuorumError("platform_unavailable", err.detail);
    }
    return err;
  }

  async erase(meeting: Meeting): Promise<void> {
    this.erased.add(meeting);
    if (!meeting.terminal) {
      await this.leave(meeting);
    }
    await this.deleteUpstream(meeting);
  }

  /** `DELETE /meetings/...`; a 404 means there was nothing to erase and is not an error. */
  private async deleteUpstream(meeting: Meeting): Promise<void> {
    try {
      await this.opts.client.deleteMeeting(meeting.platform, meeting.nativeId as string);
    } catch (err) {
      // Nothing upstream means nothing left to erase.
      if (!(err instanceof VexaHttpError && err.status === VEXA_STATUS.HTTP_NOT_FOUND)) {
        throw err;
      }
    }
  }

  private release(meeting: Meeting): void {
    if (!this.usedByAnother(meeting)) {
      this.opts.stream.unsubscribe(meeting.platform, meeting.nativeId as string);
    }
  }

  private async applyStatus(meeting: Meeting, status: string, row?: VexaMeeting): Promise<void> {
    let completion = row?.completion_reason;
    let stage = row?.failure_stage;
    if (TERMINAL_VEXA.has(status) && completion === undefined && stage === undefined) {
      try {
        const found = await this.findRow(meeting);
        completion = found?.completion_reason;
        stage = found?.failure_stage;
      } catch (err) {
        this.opts.log.warn("vexa: could not read the end reason", {
          meeting_id: meeting.id,
          native_id: meeting.nativeId,
          error: String(err),
        });
      }
    }
    const mapped = mapVexaStatus(status, completion, stage);
    meeting.setState(mapped.state, mapped.reason, refusalMessage(mapped));
    if (meeting.terminal) {
      this.release(meeting);
    }
  }

  /** Finds the meeting a frame is about: by platform and native id, else by Vexa's numeric id. */
  private route(frame: VexaFrame): Meeting[] {
    const { platform, nativeId, vexaId } = frameMeetingRef(frame);
    return this.live().filter(
      (m) =>
        (nativeId !== undefined &&
          m.nativeId === nativeId &&
          (!platform || m.platform === platform)) ||
        (vexaId !== undefined && m.vexaId === vexaId),
    );
  }

  async onFrame(frame: VexaFrame): Promise<void> {
    switch (frame.type) {
      case "transcript":
      case "transcription_segment": {
        const segs = frameSegments(frame);
        if (segs.length === 0) {
          return;
        }
        for (const m of this.route(frame)) {
          for (const { seg, final } of segs) {
            this.addSegment(m, seg, final);
          }
        }
        return;
      }
      case "chat_message":
        for (const m of this.route(frame)) {
          this.addChat(m, frame.sender, frame.text, frame.timestamp);
        }
        return;
      case "meeting.status": {
        const payload = (frame.payload ?? {}) as Record<string, unknown>;
        const status = str(payload.status) ?? str(frame.status);
        if (!status) {
          return;
        }
        for (const m of this.route(frame)) {
          await this.applyStatus(m, status);
        }
        return;
      }
      case "error": {
        const error = str(frame.error);
        // The frame names a meeting when it can be routed to one, so the failure is attributable.
        const meetings = this.route(frame);
        if (meetings.length === 0) {
          this.opts.log.warn("vexa ws error frame", { error });
          return;
        }
        for (const m of meetings) {
          this.opts.log.warn("vexa ws error frame", {
            meeting_id: m.id,
            native_id: m.nativeId,
            error,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private addSegment(m: Meeting, seg: VexaSegment, final: boolean): void {
    const text = str(seg.text) ?? "";
    if (seg.source === "chat") {
      this.addChat(m, seg.speaker, text, chatTimestamp(seg));
      return;
    }
    const speaker = person(seg.speaker);
    const start = num(seg.start ?? seg.start_time);
    const end = num(seg.end ?? seg.end_time);
    const key = str(seg.segment_id) ?? `${speaker.id}:${start}`;
    m.addSegment({ key, speaker, text, start, end, final: final && seg.completed !== false });
  }

  /**
   * Vexa delivers each chat line twice on main (a `chat_message` frame and a `source:"chat"`
   * transcript segment), so lines are de-duplicated on (sender, text, timestamp).
   */
  private addChat(m: Meeting, sender: unknown, text: unknown, timestamp: unknown): void {
    const body = (str(text) ?? "").trim();
    if (!body) {
      return;
    }
    const author = person(sender);
    const ts = typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : undefined;
    let seen = this.chatSeen.get(m);
    if (!seen) {
      seen = new Set();
      this.chatSeen.set(m, seen);
    }
    const dedupe = `${author.id}\u0000${body}\u0000${ts ?? ""}`;
    if (ts !== undefined) {
      if (seen.has(dedupe)) {
        return;
      }
      seen.add(dedupe);
    }
    if (this.isEcho(body)) {
      return;
    }
    m.addChat({ author, text: body, at: new Date(ts ?? Date.now()).toISOString() });
  }

  /** Vexa reads back the bot's own chat lines as ordinary messages; drop them once. */
  private isEcho(text: string): boolean {
    const now = Date.now();
    for (const [t, at] of this.echoes) {
      if (now - at > this.opts.echoWindowS * MS_PER_S) {
        this.echoes.delete(t);
      }
    }
    if (this.echoes.has(text)) {
      this.echoes.delete(text);
      return true;
    }
    return false;
  }
}
