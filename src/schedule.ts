import { randomBytes } from "node:crypto";
import { QuorumError, type ToolResult } from "./errors.js";
import type { Logger } from "./log.js";
import type { MeetingState, Platform, Registry, StateEvent } from "./meeting.js";
import type { Metrics } from "./metrics.js";

/**
 * Scheduled joins (docs/contract.md section 1, `meeting.schedule`): a join request held until its
 * time comes, then run through the ordinary join path. Quorum is a stateless sidecar, so schedules
 * are held in memory only and lost on restart; the caller (hive) re-arms what it still needs.
 */

const ID_BYTES = 9;

/**
 * Longest one timer may wait. Node caps a timeout delay at 2^31-1 ms (about 24.8 days) and fires
 * earlier timers at once, so a schedule further out is armed as a chain of waits this long.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `at` for meeting.schedule: ISO-8601 with an explicit UTC offset (Z or ±hh:mm). */
const ISO8601_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function newScheduleId(): string {
  return "s_" + randomBytes(ID_BYTES).toString("base64url");
}

/**
 * Parses `at`: ISO-8601 with an explicit UTC offset, in the future. Anything else (a bare local
 * time, an offset-less date, a time already past) answers invalid_argument, so a caller cannot
 * schedule a join whose time depends on quorum's own timezone.
 */
export function parseScheduleAt(raw: string, now = Date.now()): number {
  if (!ISO8601_WITH_OFFSET.test(raw)) {
    throw new QuorumError(
      "invalid_argument",
      "at must be ISO-8601 with an explicit UTC offset, such as 2027-01-05T16:00:00Z",
    );
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new QuorumError("invalid_argument", `at is not a valid date: ${raw}`);
  }
  if (ms <= now) {
    throw new QuorumError("invalid_argument", "at must be in the future");
  }
  return ms;
}

/** One scheduled join as schedule.list reports it. */
export interface ScheduledJoin {
  schedule_id: string;
  at_ms: number;
  /** The stored meeting.join arguments, run as given when the time comes. */
  args: Record<string, unknown>;
}

interface Entry extends ScheduledJoin {
  timer: NodeJS.Timeout | undefined;
}

export interface SchedulerOptions {
  registry: Registry;
  log: Logger;
  /** Most scheduled joins kept pending at once (QUORUM_SCHEDULE_MAX_PENDING). */
  maxPending: number;
  /** Counts each fire-time outcome, so a join that fails moves a runbook signal, not only a log line. */
  metrics?: Metrics;
  /** Runs the stored join at fire time: Quorum.join with the schedule id attached. */
  fire: (
    args: Record<string, unknown>,
    scheduleId: string,
  ) => Promise<ToolResult<{ meeting_id: string; platform: Platform; state: MeetingState }>>;
}

export class Scheduler {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly opts: SchedulerOptions) {}

  /** Stores and arms a join. Throws rate_limited when the pending cap is reached. */
  add(atMs: number, args: Record<string, unknown>): ScheduledJoin {
    if (this.entries.size >= this.opts.maxPending) {
      throw new QuorumError(
        "rate_limited",
        `at most ${this.opts.maxPending} scheduled joins may be pending`,
      );
    }
    const entry: Entry = { schedule_id: newScheduleId(), at_ms: atMs, args, timer: undefined };
    this.entries.set(entry.schedule_id, entry);
    this.opts.metrics?.scheduleArmed();
    this.arm(entry);
    return { schedule_id: entry.schedule_id, at_ms: entry.at_ms, args: entry.args };
  }

  /** The joins still pending, earliest first. */
  list(): ScheduledJoin[] {
    return [...this.entries.values()]
      .map((e) => ({ schedule_id: e.schedule_id, at_ms: e.at_ms, args: e.args }))
      .sort((a, b) => a.at_ms - b.at_ms);
  }

  /** Drops a pending join. False for an unknown, fired or already-cancelled schedule. */
  cancel(scheduleId: string): boolean {
    const entry = this.entries.get(scheduleId);
    if (!entry) {
      return false;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    this.entries.delete(scheduleId);
    return true;
  }

  /**
   * Drops every pending join and disarms its timer (shutdown). Schedules live in memory only, so
   * each one dropped is a meeting quorum will not attend unless the caller arms it again: one warn
   * line names them. Ids and the start time only, never the stored join arguments.
   */
  stop(): void {
    const pending = this.list();
    const [earliest] = pending;
    if (earliest) {
      this.opts.log.warn("scheduled joins dropped at shutdown", {
        count: pending.length,
        next_at: new Date(earliest.at_ms).toISOString(),
        schedules: pending.map((s) => s.schedule_id),
      });
    }
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
    }
    this.entries.clear();
  }

  /**
   * Arms one wait of at most MAX_TIMER_MS; a schedule still in the future when it fires is armed
   * again, so any horizon works without Node's timeout cap firing it early.
   */
  private arm(entry: Entry): void {
    const wait = Math.min(Math.max(entry.at_ms - Date.now(), 0), MAX_TIMER_MS);
    entry.timer = setTimeout(() => {
      if (Date.now() < entry.at_ms) {
        this.arm(entry);
        return;
      }
      void this.fire(entry);
    }, wait);
    entry.timer.unref();
  }

  /**
   * Runs the stored join, counts the outcome in quorum_scheduled_joins_total and raises one state
   * event for it: the meeting's current state with its schedule_id when it fired (so a follower of
   * the unfiltered stream can map the meeting back to the schedule), or a failed state keyed by
   * the schedule id when it did not.
   */
  private async fire(entry: Entry): Promise<void> {
    this.entries.delete(entry.schedule_id);
    let result: Awaited<ReturnType<SchedulerOptions["fire"]>>;
    try {
      result = await this.opts.fire(entry.args, entry.schedule_id);
    } catch (err) {
      this.opts.log.error("scheduled join crashed", { schedule: entry.schedule_id });
      this.opts.metrics?.scheduledJoin("failed");
      this.raise({
        type: "state",
        meeting_id: entry.schedule_id,
        schedule_id: entry.schedule_id,
        state: "failed",
        reason: "upstream_error",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!result.ok) {
      this.opts.log.warn("scheduled join failed", {
        schedule: entry.schedule_id,
        code: result.error.code,
      });
      this.opts.metrics?.scheduledJoin("failed");
      this.raise({
        type: "state",
        meeting_id: entry.schedule_id,
        schedule_id: entry.schedule_id,
        state: "failed",
        reason: result.error.code,
        message: result.error.message,
      });
      return;
    }
    const meeting = this.opts.registry.get(result.meeting_id);
    this.opts.log.info("scheduled join fired", {
      schedule: entry.schedule_id,
      meeting: result.meeting_id,
    });
    this.opts.metrics?.scheduledJoin("fired");
    this.raise({
      type: "state",
      meeting_id: result.meeting_id,
      schedule_id: entry.schedule_id,
      state: meeting?.state ?? result.state,
    });
  }

  private raise(e: StateEvent): void {
    this.opts.registry.emit(e);
  }
}
