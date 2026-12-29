import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failure, QuorumError, success, type ToolResult } from "../src/errors.js";
import { silentLogger } from "../src/log.js";
import { Metrics } from "../src/metrics.js";
import {
  Meeting,
  Registry,
  type MeetingState,
  type Platform,
  type StateEvent,
} from "../src/meeting.js";
import { Scheduler, newScheduleId, parseScheduleAt } from "../src/schedule.js";
import {
  openSse,
  startHarness,
  TOKEN,
  until,
  type Harness,
  type SseReader,
} from "./helpers/harness.js";

/** A scheduler over a real registry whose fire the test controls. */
function rig(
  fire: (
    args: Record<string, unknown>,
    scheduleId: string,
  ) => Promise<ToolResult<{ meeting_id: string; platform: Platform; state: MeetingState }>>,
  maxPending = 10,
) {
  const registry = new Registry(60_000);
  const events: StateEvent[] = [];
  registry.onEvent((e) => {
    if (e.type === "state") {
      events.push(e);
    }
  });
  const metrics = new Metrics();
  const scheduler = new Scheduler({ registry, log: silentLogger, maxPending, metrics, fire });
  return { registry, events, metrics, scheduler };
}

/** A live companion meeting in the registry, as a successful join leaves behind. */
function liveMeeting(registry: Registry): Meeting {
  const m = new Meeting({ platform: "companion", bufferSize: 10, displayName: "Hive" });
  registry.add(m);
  m.setState("live");
  return m;
}

describe("parseScheduleAt", () => {
  it("accepts ISO-8601 with a UTC offset, Z or numeric", () => {
    expect(parseScheduleAt("2027-01-05T16:00:00Z", 0)).toBe(Date.parse("2027-01-05T16:00:00Z"));
    expect(parseScheduleAt("2027-01-05T11:00:00-05:00", 0)).toBe(
      Date.parse("2027-01-05T11:00:00-05:00"),
    );
    expect(parseScheduleAt("2027-01-05T16:00:00.250Z", 0)).toBe(
      Date.parse("2027-01-05T16:00:00.250Z"),
    );
  });

  it("refuses a time without an explicit offset, a bad date or the past", () => {
    const now = Date.parse("2027-01-05T15:00:00Z");
    const bad = [
      "2027-01-05T16:00:00", // no offset: would depend on quorum's timezone
      "2027-01-05T16:00:00+0500", // offset without the colon
      "2027-01-05 16:00:00Z", // a space, not T
      "2027-01-05", // date only
      "not a date",
      "2027-01-05T25:00:00Z", // no such hour
      "2027-01-05T15:00:00Z", // exactly now
      "2027-01-05T14:00:00Z", // the past
    ];
    for (const at of bad) {
      let err: unknown;
      try {
        parseScheduleAt(at, now);
      } catch (e) {
        err = e;
      }
      expect(err, at).toBeInstanceOf(QuorumError);
      expect((err as QuorumError).code, at).toBe("invalid_argument");
    }
  });
});

describe("Scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("generates distinct s_-prefixed ids", () => {
    const a = newScheduleId();
    expect(a).toMatch(/^s_[A-Za-z0-9_-]+$/);
    expect(newScheduleId()).not.toBe(a);
  });

  it("fires at the time given and raises the meeting's state with its schedule_id", async () => {
    const fired: { args: Record<string, unknown>; scheduleId: string }[] = [];
    const { registry, events, scheduler } = rig(async (args, scheduleId) => {
      fired.push({ args, scheduleId });
      const m = liveMeeting(registry);
      return success({ meeting_id: m.id, platform: "companion", state: m.state });
    });
    const at = Date.now() + 5000;
    const s = scheduler.add(at, { platform: "companion", display_name: "Hive" });
    expect(s).toMatchObject({ at_ms: at, args: { platform: "companion", display_name: "Hive" } });
    expect(s.schedule_id).toMatch(/^s_/);
    expect(scheduler.list()).toEqual([s]);

    await vi.advanceTimersByTimeAsync(4999);
    expect(fired).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fired).toEqual([
      { args: { platform: "companion", display_name: "Hive" }, scheduleId: s.schedule_id },
    ]);
    expect(scheduler.list()).toEqual([]);
    const [meeting] = registry.all();
    if (!meeting) {
      throw new Error("the fired join created no meeting");
    }
    expect(events.at(-1)).toEqual({
      type: "state",
      meeting_id: meeting.id,
      schedule_id: s.schedule_id,
      state: "live",
    });
  });

  it("raises a failed state event keyed by the schedule id when the join fails", async () => {
    const { events, scheduler } = rig(async () =>
      failure("platform_unavailable", "QUORUM_VEXA_URL is not set"),
    );
    const s = scheduler.add(Date.now() + 100, {});
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual([
      {
        type: "state",
        meeting_id: s.schedule_id,
        schedule_id: s.schedule_id,
        state: "failed",
        reason: "platform_unavailable",
        message: "QUORUM_VEXA_URL is not set",
      },
    ]);
  });

  it("raises a failed state event when fire crashes", async () => {
    const { events, scheduler } = rig(async () => {
      throw new Error("boom");
    });
    const s = scheduler.add(Date.now() + 100, {});
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual([
      {
        type: "state",
        meeting_id: s.schedule_id,
        schedule_id: s.schedule_id,
        state: "failed",
        reason: "upstream_error",
        message: "boom",
      },
    ]);
  });

  it("seeds both scheduled-join outcomes at 0 when a schedule is armed, never before", () => {
    const { metrics, scheduler } = rig(async () => failure("upstream_error", "unreachable"));
    // A process with no schedule ever armed exports no series, like an unconfigured adapter.
    expect(metrics.render()).not.toContain("quorum_scheduled_joins_total{");
    scheduler.add(Date.now() + 1000, {});
    const text = metrics.render();
    // Seeded at 0, so a scraper's increase() sees the first event rather than missing it (#409).
    expect(text).toContain('quorum_scheduled_joins_total{outcome="fired"} 0');
    expect(text).toContain('quorum_scheduled_joins_total{outcome="failed"} 0');
  });

  it("counts a refused or crashed fire as failed and a run join as fired", async () => {
    const refused = rig(async () => failure("platform_unavailable", "QUORUM_VEXA_URL is not set"));
    refused.scheduler.add(Date.now() + 100, {});
    await vi.advanceTimersByTimeAsync(100);
    expect(refused.metrics.render()).toContain(
      'quorum_scheduled_joins_total{outcome="failed"} 1',
    );

    const crashed = rig(async () => {
      throw new Error("boom");
    });
    crashed.scheduler.add(Date.now() + 100, {});
    await vi.advanceTimersByTimeAsync(100);
    expect(crashed.metrics.render()).toContain(
      'quorum_scheduled_joins_total{outcome="failed"} 1',
    );

    const {
      registry,
      metrics: firedMetrics,
      scheduler: firedScheduler,
    } = rig(async () => {
      const m = liveMeeting(registry);
      return success({ meeting_id: m.id, platform: "companion", state: m.state });
    });
    firedScheduler.add(Date.now() + 100, {});
    await vi.advanceTimersByTimeAsync(100);
    const text = firedMetrics.render();
    expect(text).toContain('quorum_scheduled_joins_total{outcome="fired"} 1');
    expect(text).toContain('quorum_scheduled_joins_total{outcome="failed"} 0');
  });

  it("lists earliest first and cancels a pending join, which then never fires", async () => {
    const fired: string[] = [];
    const { scheduler } = rig(async (_args, scheduleId) => {
      fired.push(scheduleId);
      return failure("upstream_error", "unreachable");
    });
    const late = scheduler.add(Date.now() + 10_000, {});
    const early = scheduler.add(Date.now() + 5000, {});
    expect(scheduler.list().map((s) => s.schedule_id)).toEqual([
      early.schedule_id,
      late.schedule_id,
    ]);

    expect(scheduler.cancel(early.schedule_id)).toBe(true);
    expect(scheduler.cancel(early.schedule_id)).toBe(false);
    expect(scheduler.cancel("s_nope")).toBe(false);
    expect(scheduler.list().map((s) => s.schedule_id)).toEqual([late.schedule_id]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fired).toEqual([late.schedule_id]);
  });

  it("warns once at shutdown naming the dropped joins, never their arguments", () => {
    const lines: { msg: string; fields?: unknown }[] = [];
    const scheduler = new Scheduler({
      registry: new Registry(60_000),
      log: {
        ...silentLogger,
        warn: (msg, fields) => {
          lines.push({ msg, fields });
        },
      },
      maxPending: 10,
      fire: async () => failure("upstream_error", "unreachable"),
    });
    scheduler.stop();
    expect(lines).toEqual([]);

    const now = Date.now();
    const late = scheduler.add(now + 2000, { url: "https://meet.google.com/abc-defg-hij" });
    const early = scheduler.add(now + 1000, {});
    scheduler.stop();
    expect(lines).toEqual([
      {
        msg: "scheduled joins dropped at shutdown",
        fields: {
          count: 2,
          next_at: new Date(now + 1000).toISOString(),
          schedules: [early.schedule_id, late.schedule_id],
        },
      },
    ]);
    expect(scheduler.list()).toEqual([]);
  });

  it("refuses a schedule past the pending cap", () => {
    const { scheduler } = rig(async () => failure("upstream_error", "unreachable"), 2);
    scheduler.add(Date.now() + 1000, {});
    scheduler.add(Date.now() + 2000, {});
    expect(() => scheduler.add(Date.now() + 3000, {})).toThrowError(/at most 2 scheduled joins/);
  });

  it("re-arms a schedule further out than one timer may wait", async () => {
    const fired: string[] = [];
    const { scheduler } = rig(async (_args, scheduleId) => {
      fired.push(scheduleId);
      return failure("upstream_error", "unreachable");
    });
    // Past Node's 2^31-1 ms timeout cap, where a plain setTimeout would fire early.
    const horizon = 2 ** 31 - 1;
    const s = scheduler.add(Date.now() + horizon + 1000, {});
    await vi.advanceTimersByTimeAsync(horizon);
    expect(fired).toEqual([]);
    expect(scheduler.list()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fired).toEqual([s.schedule_id]);
  });

  it("drops every pending join on stop", async () => {
    const fired: string[] = [];
    const { scheduler } = rig(async (_args, scheduleId) => {
      fired.push(scheduleId);
      return failure("upstream_error", "unreachable");
    });
    scheduler.add(Date.now() + 1000, {});
    scheduler.add(Date.now() + 2000, {});
    scheduler.stop();
    expect(scheduler.list()).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fired).toEqual([]);
  });
});

describe("meeting.schedule over MCP", () => {
  let h: Harness;
  let sse: SseReader;

  beforeEach(async () => {
    h = await startHarness({ QUORUM_TRANSCRIBE_URL: "http://127.0.0.1:9" });
    sse = await openSse(h.q.url + "/events");
  });
  afterEach(async () => {
    sse.close();
    await h.close();
  });

  const atIn = (ms: number): string => new Date(Date.now() + ms).toISOString();

  it("validates at and the join arguments at scheduling time", async () => {
    const companion = { platform: "companion", display_name: "Hive" };
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ...companion }, /at must be a non-empty string/],
      [{ ...companion, at: "2027-01-05T16:00:00" }, /explicit UTC offset/],
      [{ ...companion, at: "2000-01-01T00:00:00Z" }, /in the future/],
      [{ at: atIn(60_000) }, /url must be a non-empty string/],
      [
        { at: atIn(60_000), url: "https://meet.google.com/abc-defg-hij" },
        /display_name must be a non-empty string/,
      ],
      [
        { at: atIn(60_000), url: "https://example.com/x", display_name: "Hive" },
        /unsupported meeting host/,
      ],
      [
        { at: atIn(60_000), url: "https://meet.google.com/abc-defg-hij", display_name: "Hive" },
        /google_meet is not configured/,
      ],
    ];
    for (const [args, message] of cases) {
      const r = await h.call("meeting.schedule", args);
      expect(r, JSON.stringify(args)).toMatchObject({ ok: false });
      expect((r.error as { message: string }).message, JSON.stringify(args)).toMatch(message);
    }
  });

  it("schedules, lists and cancels", async () => {
    const at = atIn(60_000);
    const r = await h.call("meeting.schedule", {
      at,
      platform: "companion",
      display_name: "Hive",
    });
    expect(r).toMatchObject({ ok: true });
    const scheduleId = r.schedule_id as string;
    expect(scheduleId).toMatch(/^s_/);
    expect(r.at_ms).toBe(Date.parse(at));

    const list = await h.call("schedule.list");
    expect(list).toEqual({
      ok: true,
      schedules: [
        {
          schedule_id: scheduleId,
          at_ms: Date.parse(at),
          args: { platform: "companion", display_name: "Hive" },
        },
      ],
    });

    expect(await h.call("schedule.cancel", { schedule_id: scheduleId })).toEqual({
      ok: true,
      cancelled: true,
    });
    expect(await h.call("schedule.list")).toEqual({ ok: true, schedules: [] });
    expect(await h.call("schedule.cancel", { schedule_id: scheduleId })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("joins at the time given and the meeting's events carry schedule_id", async () => {
    const r = await h.call("meeting.schedule", {
      at: atIn(300),
      platform: "companion",
      display_name: "Hive",
      host_name: "Alice",
    });
    expect(r).toMatchObject({ ok: true });
    const scheduleId = r.schedule_id as string;

    await until(() => h.q.quorum.registry.all().length > 0);
    const [meeting] = h.q.quorum.registry.all();
    if (!meeting) {
      throw new Error("the scheduled join created no meeting");
    }
    expect(meeting.platform).toBe("companion");
    await until(() => meeting.state === "live");

    // The meeting's own live event and the scheduler's snapshot both carry the schedule id, so a
    // follower of the unfiltered stream can map the meeting back to the schedule.
    await sse.waitFor((events) =>
      events.some(
        (e) => e.type === "state" && e.meeting_id === meeting.id && e.schedule_id === scheduleId,
      ),
    );
    const states = sse.events.filter((e) => e.type === "state" && "schedule_id" in e);
    expect(states.filter((e) => e.meeting_id === meeting.id).map((e) => e.state)).toContain("live");

    // meeting.list carries the same schedule_id, so a consumer that lost the stream can map
    // the meeting back to its schedule through the pull surface too.
    expect(await h.call("meeting.list")).toEqual({
      ok: true,
      meetings: [
        {
          meeting_id: meeting.id,
          platform: "companion",
          state: "live",
          schedule_id: scheduleId,
        },
      ],
    });
  });

  it("answers rate_limited past the pending cap", async () => {
    await h.close();
    sse.close();
    h = await startHarness({
      QUORUM_TRANSCRIBE_URL: "http://127.0.0.1:9",
      QUORUM_SCHEDULE_MAX_PENDING: "1",
    });
    const first = await h.call("meeting.schedule", {
      at: atIn(60_000),
      platform: "companion",
      display_name: "Hive",
    });
    expect(first).toMatchObject({ ok: true });
    const second = await h.call("meeting.schedule", {
      at: atIn(90_000),
      platform: "companion",
      display_name: "Hive",
    });
    expect(second).toMatchObject({
      ok: false,
      error: { code: "rate_limited", message: /at most 1 scheduled joins/ },
    });
  });

  it("answers rate_limited past QUORUM_MAX_MEETINGS, for a join and for a schedule that fires", async () => {
    await h.close();
    sse.close();
    h = await startHarness({
      QUORUM_TRANSCRIBE_URL: "http://127.0.0.1:9",
      QUORUM_MAX_MEETINGS: "1",
    });
    sse = await openSse(h.q.url + "/events");
    const first = await h.call("meeting.join", { platform: "companion", display_name: "Hive" });
    expect(first).toMatchObject({ ok: true, state: "live" });

    const second = await h.call("meeting.join", { platform: "companion", display_name: "Hive" });
    expect(second).toMatchObject({
      ok: false,
      error: { code: "rate_limited", message: /at most 1 meetings/ },
    });
    expect(h.q.quorum.registry.all()).toHaveLength(1);

    // Pending schedules do not count; one that fires at the cap fails with rate_limited.
    const s = await h.call("meeting.schedule", {
      at: atIn(300),
      platform: "companion",
      display_name: "Hive",
    });
    expect(s).toMatchObject({ ok: true });
    const scheduleId = s.schedule_id as string;
    await sse.waitFor((events) =>
      events.some(
        (e) =>
          e.type === "state" &&
          e.schedule_id === scheduleId &&
          e.state === "failed" &&
          e.reason === "rate_limited",
      ),
    );

    // The missed join moves the scheduled-join counter even though no meeting exists for
    // quorum_meetings to count, and the pending gauge reads the scheduler at scrape time.
    const scrape = await fetch(h.q.url + "/metrics", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const text = await scrape.text();
    expect(text).toContain('quorum_scheduled_joins_total{outcome="failed"} 1');
    expect(text).toContain('quorum_scheduled_joins_total{outcome="fired"} 0');
    expect(text).toContain("quorum_schedules_pending 0");

    // An ended meeting frees its slot even while it is still retained for reading.
    expect(await h.call("meeting.leave", { meeting_id: first.meeting_id })).toMatchObject({
      ok: true,
    });
    expect(
      await h.call("meeting.join", { platform: "companion", display_name: "Hive" }),
    ).toMatchObject({ ok: true, state: "live" });
  });
});
