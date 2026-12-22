import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger, type Logger } from "../src/log.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import {
  openSse,
  startHarness,
  tempDir,
  until,
  writeSecret,
  type Harness,
} from "./helpers/harness.js";

const fake = new FakeVexa();
let h: Harness;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.stop());

const SYNC_SETTLE_MS = 20;
/** Whether this harness's feed has opened and its first REST read has been answered. */
let feedSynced = false;

function start(env: Record<string, string> = {}, log: Logger = silentLogger): Promise<Harness> {
  feedSynced = false;
  return startHarness(
    {
      QUORUM_VEXA_URL: fake.url,
      QUORUM_VEXA_API_KEY_FILE: writeSecret(tempDir(), "vexa", fake.apiKey),
      QUORUM_VEXA_WS_BACKOFF_MIN_MS: "10",
      QUORUM_VEXA_WS_BACKOFF_MAX_MS: "20",
      QUORUM_CHAT_MAX_CHARS: "20",
      QUORUM_CHAT_CONFIRM_TIMEOUT_MS: "200",
      QUORUM_CHAT_CONFIRM_POLL_MS: "10",
      QUORUM_SAY_CONFIRM_TIMEOUT_MS: "300",
      QUORUM_SAY_POLL_MS: "10",
      QUORUM_LOBBY_TIMEOUT_S: "90",
      ...env,
    },
    undefined,
    log,
  );
}

/** Replaces the harness with one started with other settings. */
async function restart(env: Record<string, string>, log?: Logger): Promise<void> {
  await h.close();
  await fresh();
  h = await start(env, log);
}

/** Waits for the last harness's feed to be gone, so joinMeet waits for this one's subscription. */
async function fresh(): Promise<void> {
  await until(() => fake.sockets.size === 0);
  fake.subscribeFrames.length = 0;
}

beforeEach(async () => {
  fake.reset();
  fake.requests.length = 0;
  fake.rows.length = 0;
  await fresh();
  h = await start();
});
afterEach(() => h.close());

const MEET = "https://meet.google.com/abc-defg-hij";

async function joinMeet(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await h.call("meeting.join", { url: MEET, display_name: "Hive notes", ...extra });
  expect(r).toMatchObject({ ok: true, platform: "google_meet", state: "requested" });
  await until(() => fake.sockets.size > 0 && fake.subscribeFrames.length > 0);
  if (!feedSynced) {
    // The feed opens on a harness's first join, and the adapter then reads the bot's row once
    // over REST. Let that answer land before a test sends frames, or it could undo them.
    await until(() => fake.requests.some((x) => x.method === "GET" && x.path.startsWith("/bots?")));
    await new Promise((res) => setTimeout(res, SYNC_SETTLE_MS));
    feedSynced = true;
  }
  return r.meeting_id as string;
}

function status(s: string, nativeId = "abc-defg-hij", id = 100): Record<string, unknown> {
  return {
    type: "meeting.status",
    meeting: { id, platform: "google_meet", native_id: nativeId },
    payload: { status: s },
  };
}

async function goLive(): Promise<string> {
  const id = await joinMeet();
  fake.broadcast(status("active"));
  await until(() => h.q.quorum.registry.get(id)?.state === "live");
  return id;
}

describe("meeting.join and lifecycle", () => {
  it("joins, streams state, segments and chat over SSE, and reads the transcript", async () => {
    const id = await joinMeet();
    const post = fake.requests.find((r) => r.method === "POST" && r.path === "/bots");
    expect(post?.body).toEqual({
      platform: "google_meet",
      native_meeting_id: "abc-defg-hij",
      bot_name: "Hive notes",
      recording_enabled: false,
      automatic_leave: { max_wait_for_admission: 90_000 },
    });
    expect(fake.subscribeFrames.at(-1)).toEqual({
      action: "subscribe",
      meetings: [{ platform: "google_meet", native_id: "abc-defg-hij" }],
    });

    const sse = await openSse(`${h.q.url}/events?meeting_id=${id}`);
    const all = await openSse(`${h.q.url}/events`);
    await sse.waitFor((e) => e.length === 1);
    expect(sse.events[0]).toEqual({ type: "state", meeting_id: id, state: "requested" });

    fake.broadcast(status("joining"));
    fake.broadcast(status("awaiting_admission"));
    fake.broadcast({
      type: "meeting.status",
      meeting_id: 100,
      native: "abc-defg-hij",
      status: "active",
    });
    await sse.waitFor((e) => e.filter((x) => x.type === "state").length === 4);
    expect(sse.events.slice(1).map((e) => e.state)).toEqual(["joining", "lobby", "live"]);

    fake.broadcast({
      type: "transcript",
      meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
      speaker: "Alice",
      confirmed: [
        {
          segment_id: "s:1",
          speaker: "Alice",
          text: "Hello team",
          start: 1.5,
          end: 2.5,
          completed: true,
        },
      ],
      pending: [
        {
          segment_id: "s:2",
          speaker: "Bob",
          text: "and then",
          start: 3,
          end: 3.4,
          completed: false,
        },
      ],
    });
    fake.broadcast({
      type: "transcript",
      meeting: { id: 100 },
      confirmed: [
        {
          segment_id: "s:2",
          speaker: "Bob",
          text: "and then we ship",
          start: 3,
          end: 4,
          completed: true,
        },
      ],
      pending: [],
    });
    fake.broadcast({
      type: "transcription_segment",
      meeting: { id: 100 },
      speaker: "Carol",
      text: "single",
      start_time: 5,
      end_time: 6,
      completed: true,
      segment_id: "s:3",
    });
    fake.broadcast({
      type: "chat_message",
      meeting: { id: 100, native_id: "abc-defg-hij", platform: "google_meet" },
      sender: "Alice",
      text: "agenda in doc",
      timestamp: 1783728000000,
      is_from_bot: false,
    });
    // The same chat line again as a source:"chat" transcript segment: delivered once.
    fake.broadcast({
      type: "transcript",
      meeting: { id: 100 },
      confirmed: [
        {
          segment_id: "c:1",
          speaker: "Alice",
          text: "agenda in doc",
          start: 1783728000,
          end: 1783728000,
          completed: true,
          source: "chat",
        },
      ],
      pending: [],
    });
    fake.broadcast({
      type: "transcript",
      meeting: { id: 100 },
      confirmed: [
        {
          segment_id: "c:2",
          speaker: "Dan",
          text: "via segment",
          start: 2,
          end: 2,
          completed: true,
          source: "chat",
          absolute_start_time: "2026-07-11T08:00:00Z",
        },
      ],
      pending: [],
    });
    fake.broadcast({ type: "error", error: "subscription_revoked" });
    fake.broadcast({ type: "something.new" });
    fake.broadcast({ type: "meeting.status", meeting: { id: 100 }, payload: {} });
    fake.broadcast({
      type: "transcript",
      meeting: { id: 999, native_id: "other" },
      confirmed: [{ text: "not ours" }],
    });

    await sse.waitFor((e) => e.filter((x) => x.type === "chat").length === 2);
    await sse.waitFor((e) => e.filter((x) => x.type === "segment").length === 4);
    const segs = sse.events.filter((e) => e.type === "segment");
    expect(segs.map((s) => [s.seq, s.text, s.final])).toEqual([
      [1, "Hello team", true],
      [2, "and then", false],
      [3, "and then we ship", true],
      [4, "single", true],
    ]);
    expect(segs[0]).toEqual({
      type: "segment",
      meeting_id: id,
      seq: 1,
      speaker: { id: "Alice", name: "Alice" },
      text: "Hello team",
      start: 1.5,
      end: 2.5,
      final: true,
    });
    const chats = sse.events.filter((e) => e.type === "chat");
    expect(chats[0]).toEqual({
      type: "chat",
      meeting_id: id,
      seq: 5,
      author: { id: "Alice", name: "Alice" },
      text: "agenda in doc",
      at: new Date(1783728000000).toISOString(),
    });
    expect(chats[1]).toMatchObject({ text: "via segment", at: "2026-07-11T08:00:00.000Z" });
    expect(sse.raw.some((r) => r.startsWith("id: 1\n"))).toBe(true);
    await all.waitFor((e) => e.filter((x) => x.type === "segment").length === 4);

    const tr = await h.call("transcript.read", { meeting_id: id });
    expect(tr).toMatchObject({ ok: true, next_seq: 4 });
    expect((tr.segments as { text: string }[]).map((s) => s.text)).toEqual([
      "Hello team",
      "and then we ship",
      "single",
    ]);
    expect(await h.call("transcript.read", { meeting_id: id, after_seq: 3 })).toMatchObject({
      segments: [{ text: "single" }],
      next_seq: 4,
    });
    expect(await h.call("transcript.read", { meeting_id: id, after_seq: -1 })).toMatchObject({
      ok: false,
      error: { code: "invalid_argument" },
    });

    const st = await h.call("meeting.status", { meeting_id: id });
    expect(st).toMatchObject({ ok: true, state: "live" });
    expect((st.participants as { name: string }[]).map((p) => p.name).sort()).toEqual([
      "Alice",
      "Bob",
      "Carol",
      "Dan",
    ]);

    const replay = await openSse(`${h.q.url}/events?meeting_id=${id}&after_seq=4`);
    await replay.waitFor((e) => e.length >= 3);
    expect(replay.events.map((e) => e.type)).toEqual(["state", "chat", "chat"]);

    sse.close();
    all.close();
    replay.close();
  });

  it("is idempotent for the same meeting URL", async () => {
    const a = await joinMeet();
    const b = await h.call("meeting.join", { url: "abc-defg-hij", display_name: "Hive notes" });
    expect(b.meeting_id).toBe(a);
    expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/bots").length).toBe(1);
  });

  it("passes passcodes, Teams hosts, legacy URLs and voice through to Vexa", async () => {
    await h.call("meeting.join", {
      url: "https://teams.microsoft.com/meet/1234567890123?p=PASS",
      display_name: "H",
      voice: true,
    });
    await h.call("meeting.join", {
      url: "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc@thread.v2/0",
      display_name: "H",
    });
    await h.call("meeting.join", {
      url: "https://zoom.us/j/1234567890?pwd=z",
      display_name: "H",
      platform: "zoom",
    });
    const bodies = fake.requests
      .filter((r) => r.path === "/bots" && r.method === "POST")
      .map((r) => r.body as Record<string, unknown>);
    expect(bodies[0]).toMatchObject({
      platform: "teams",
      native_meeting_id: "1234567890123",
      passcode: "PASS",
      teams_base_host: "teams.microsoft.com",
      voice_agent_enabled: true,
    });
    expect(bodies[1]).toMatchObject({
      platform: "teams",
      meeting_url: expect.stringContaining("meetup-join"),
    });
    expect(bodies[2]).toMatchObject({
      platform: "zoom",
      native_meeting_id: "1234567890",
      passcode: "z",
      meeting_url: "https://zoom.us/j/1234567890?pwd=z",
    });
    expect(bodies[2]).not.toHaveProperty("voice_agent_enabled");
  });

  it("sends Vexa the exact Zoom /bots shape, meeting_url included", async () => {
    const url = "https://us05web.zoom.us/j/81234567890?pwd=PLACEHOLDER";
    const r = await h.call("meeting.join", { url, display_name: "Betty", voice: true });
    expect(r).toMatchObject({ ok: true, platform: "zoom", state: "requested" });
    const body = fake.requests.find((x) => x.path === "/bots" && x.method === "POST")?.body;
    expect(body).toEqual({
      platform: "zoom",
      native_meeting_id: "81234567890",
      bot_name: "Betty",
      recording_enabled: false,
      automatic_leave: { max_wait_for_admission: 90_000 },
      voice_agent_enabled: true,
      passcode: "PLACEHOLDER",
      meeting_url: url,
    });
  });

  it("builds the Zoom meeting_url for a bare numeric id", async () => {
    await h.call("meeting.join", { url: "1234567890", display_name: "H" });
    const body = fake.requests.find((x) => x.path === "/bots" && x.method === "POST")?.body;
    expect(body).toMatchObject({
      platform: "zoom",
      native_meeting_id: "1234567890",
      meeting_url: "https://zoom.us/j/1234567890",
    });
    expect(body).not.toHaveProperty("passcode");
  });

  it.each([
    [{ url: "https://example.com/x", display_name: "H" }, "invalid_argument"],
    [{ url: MEET }, "invalid_argument"],
    [{ url: MEET, display_name: "x".repeat(101) }, "invalid_argument"],
    [{ url: MEET, display_name: "H", platform: "teams" }, "invalid_argument"],
    [{ url: MEET, display_name: 5 }, "invalid_argument"],
    [{ url: MEET, display_name: "H", voice: "yes" }, "invalid_argument"],
    [{ display_name: "H" }, "invalid_argument"],
    [{ platform: "discord", guild_id: "123456", channel_id: "654321" }, "platform_unavailable"],
    [{ platform: "discord", guild_id: "x", channel_id: "654321" }, "invalid_argument"],
  ])("rejects join %j with %s", async (args, code) => {
    expect(await h.call("meeting.join", args)).toMatchObject({ ok: false, error: { code } });
  });

  it.each([
    [500, "upstream_error"],
    [429, "rate_limited"],
    [422, "invalid_argument"],
    [403, "upstream_error"],
  ])("maps a POST /bots %i to %s and forgets the meeting", async (statusCode, code) => {
    fake.on("POST", /^\/bots$/, { status: statusCode, body: { detail: "upstream says no" } });
    const r = await h.call("meeting.join", { url: MEET, display_name: "H" });
    expect(r).toMatchObject({
      ok: false,
      error: { code, message: expect.stringContaining("upstream says no") },
    });
    expect(h.q.quorum.registry.all()).toEqual([]);
  });

  it("adopts a bot that is already running on 409, and fails when there is none", async () => {
    fake.on("POST", /^\/bots$/, { status: 409, body: { detail: "bot exists" } });
    let r = await h.call("meeting.join", { url: MEET, display_name: "H" });
    expect(r).toMatchObject({ ok: false, error: { code: "upstream_error" } });
    fake.rows.push({
      id: 7,
      platform: "google_meet",
      native_meeting_id: "abc-defg-hij",
      status: "active",
    });
    r = await h.call("meeting.join", { url: MEET, display_name: "H" });
    expect(r).toMatchObject({ ok: true, state: "live" });
    expect(h.q.quorum.registry.get(r.meeting_id as string)?.vexaId).toBe(7);
  });

  it("maps terminal statuses using the end reason from GET /bots", async () => {
    const cases: [string, string | null, string | null, string, string | undefined][] = [
      ["completed", "platform_join_refused", null, "blocked", "platform_join_refused"],
      ["failed", "awaiting_admission_timeout", "awaiting_admission", "failed", "lobby_timeout"],
      ["completed", "left_alone", null, "ended", "left_alone"],
      ["failed", null, "joining", "failed", "failed_while_joining"],
      ["completed", null, null, "ended", undefined],
      ["failed", null, null, "failed", undefined],
    ];
    for (const [vexaStatus, reason, stage, state, why] of cases) {
      const id = await joinMeet();
      const row = fake.rows[0];
      if (!row) throw new Error("no row");
      row.completion_reason = reason;
      row.failure_stage = stage;
      row.status = vexaStatus;
      fake.broadcast(status(vexaStatus, "abc-defg-hij", row.id));
      await until(() => h.q.quorum.registry.get(id)?.terminal === true);
      const m = h.q.quorum.registry.get(id);
      expect([m?.state, m?.reason]).toEqual([state, why]);
      await until(
        () =>
          fake.subscribeFrames.some((f) => (f as { action?: string }).action === "unsubscribe") ||
          fake.sockets.size === 0,
      );
    }
  });

  it("still ends the meeting when the end reason cannot be read", async () => {
    const id = await joinMeet();
    fake.on("GET", /^\/bots/, { status: 500 });
    fake.broadcast(status("completed"));
    await until(() => h.q.quorum.registry.get(id)?.state === "ended");
  });

  it("maps needs_help, stopping and unknown statuses", async () => {
    const id = await joinMeet();
    fake.broadcast(status("needs_human_help"));
    await until(() => h.q.quorum.registry.get(id)?.reason === "needs_help");
    expect(h.q.quorum.registry.get(id)?.state).toBe("lobby");
    fake.broadcast(status("brand_new_status"));
    await until(() => h.q.quorum.registry.get(id)?.reason === "brand_new_status");
    fake.broadcast(status("stopping"));
    await until(() => h.q.quorum.registry.get(id)?.state === "ended");
  });
});

describe("log lines name the meeting", () => {
  interface Line {
    level: string;
    msg: string;
    fields?: Record<string, unknown>;
  }

  it("carries the meeting id on tool calls, join failures, ws error frames and end reasons", async () => {
    const lines: Line[] = [];
    const log: Logger = {
      ...silentLogger,
      info: (msg, fields) => lines.push({ level: "info", msg, fields }),
      warn: (msg, fields) => lines.push({ level: "warn", msg, fields }),
    };
    await h.close();
    h = await start({}, log);

    // A join Vexa refuses: the warn names the meeting quorum minted and just removed.
    fake.on("POST", /^\/bots$/, { status: 500, body: { detail: "gateway down" } });
    await expect(
      h.call("meeting.join", { url: MEET, display_name: "Hive notes" }),
    ).resolves.toMatchObject({ ok: false });
    fake.reset();
    const joinWarn = lines.find((l) => l.msg === "meeting.join failed");
    expect(joinWarn?.fields?.meeting_id).toMatch(/^m_[A-Za-z0-9_-]+$/);
    // The failed join also logs its state transition, naming the same meeting.
    expect(
      lines.find((l) => l.msg === "meeting state changed" && l.fields?.state === "failed")?.fields
        ?.meeting_id,
    ).toBe(joinWarn?.fields?.meeting_id);

    // Tool call lines name the meeting they are about, also on failure; a junk id logs nothing.
    const id = await joinMeet();
    await h.call("meeting.status", { meeting_id: id });
    expect(
      lines.find((l) => l.msg === "tool call" && l.fields?.tool === "meeting.status")?.fields,
    ).toMatchObject({ meeting_id: id, ok: true });
    await h.call("meeting.leave", { meeting_id: "m_gone00000" });
    expect(
      lines.find((l) => l.msg === "tool call failed" && l.fields?.tool === "meeting.leave")?.fields,
    ).toMatchObject({ error_code: "not_found", meeting_id: "m_gone00000" });
    await h.call("meeting.leave", { meeting_id: "junk" });
    expect(
      lines.find(
        (l) =>
          l.msg === "tool call failed" &&
          l.fields?.tool === "meeting.leave" &&
          !l.fields?.meeting_id,
      )?.fields,
    ).toMatchObject({ error_code: "not_found" });

    // A ws error frame that routes to a meeting names it; one that routes to nothing cannot.
    fake.broadcast({
      type: "error",
      meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
      error: "recording failed",
    });
    fake.broadcast({ type: "error", error: "unattributed" });
    await until(() => lines.filter((l) => l.msg === "vexa ws error frame").length === 2);
    const frames = lines.filter((l) => l.msg === "vexa ws error frame");
    expect(frames.find((l) => l.fields?.meeting_id === id)?.fields).toMatchObject({
      meeting_id: id,
      native_id: "abc-defg-hij",
      error: "recording failed",
    });
    expect(frames.find((l) => !l.fields?.meeting_id)?.fields).toEqual({ error: "unattributed" });

    // An end reason that cannot be read: the warn names the meeting it ended.
    fake.on("GET", /^\/bots/, { status: 500 });
    fake.broadcast(status("completed"));
    await until(() => h.q.quorum.registry.get(id)?.state === "ended");
    expect(
      lines.find((l) => l.msg === "vexa: could not read the end reason")?.fields,
    ).toMatchObject({
      meeting_id: id,
      native_id: "abc-defg-hij",
    });

    // The meeting's lifecycle left a trace in the logs, one line per transition.
    const transitions = lines.filter(
      (l) => l.msg === "meeting state changed" && l.fields?.meeting_id === id,
    );
    expect(transitions.length).toBeGreaterThan(0);
    expect(transitions.at(-1)?.fields).toMatchObject({ state: "ended", platform: "google_meet" });
  });
});

describe("chat.post and say", () => {
  it("posts chat when live and drops the bot's own echo", async () => {
    const id = await goLive();
    const sse = await openSse(`${h.q.url}/events?meeting_id=${id}`);
    const r = await h.call("chat.post", { meeting_id: id, text: "recording notice" });
    expect(r).toMatchObject({ ok: true });
    expect(Date.parse(r.posted_at as string)).not.toBeNaN();
    const req = fake.requests.find((x) => x.path === "/bots/google_meet/abc-defg-hij/chat");
    expect(req?.body).toEqual({ text: "recording notice" });
    fake.broadcast({
      type: "chat_message",
      meeting: { native_id: "abc-defg-hij" },
      sender: "Hive notes",
      text: "recording notice",
      timestamp: 1,
    });
    fake.broadcast({
      type: "chat_message",
      meeting: { native_id: "abc-defg-hij" },
      sender: "Alice",
      text: "thanks",
      timestamp: 2,
    });
    fake.broadcast({
      type: "chat_message",
      meeting: { native_id: "abc-defg-hij" },
      sender: "Alice",
      text: "  ",
    });
    fake.broadcast({
      type: "chat_message",
      meeting: { native_id: "abc-defg-hij" },
      sender: 42,
      text: "no timestamp",
    });
    await sse.waitFor((e) => e.filter((x) => x.type === "chat").length === 2);
    expect(sse.events.filter((e) => e.type === "chat").map((e) => e.text)).toEqual([
      "thanks",
      "no timestamp",
    ]);
    sse.close();
  });

  it.each([
    [{ status: 409, body: { detail: "bot not admitted" } }, "not_live"],
    [{ status: 404, body: { detail: "No active meeting for this bot" } }, "not_live"],
    [{ status: 404, body: { detail: "Not Found" } }, "platform_unavailable"],
    [
      { status: 422, body: { detail: "in-meeting chat cannot be sent on 'zoom'" } },
      "platform_unavailable",
    ],
    [{ status: 422, body: { detail: "'text' must be a non-empty string" } }, "invalid_argument"],
    [
      { status: 429, body: { detail: "slow down" }, headers: { "Retry-After": "5" } },
      "rate_limited",
    ],
    [{ status: 502, body: { detail: "bad gateway" } }, "upstream_error"],
  ])("maps chat reply %j to %s", async (reply, code) => {
    const id = await goLive();
    fake.on("POST", /\/chat$/, reply);
    expect(await h.call("chat.post", { meeting_id: id, text: "hi" })).toMatchObject({
      ok: false,
      error: { code },
    });
  });

  it("answers delivery unconfirmed without confirm, and never reads the delivery record", async () => {
    const id = await goLive();
    const r = await h.call("chat.post", { meeting_id: id, text: "hello" });
    expect(r).toMatchObject({ ok: true, delivery: "unconfirmed" });
    expect(fake.requests.some((x) => x.method === "GET" && /\/chat\//.test(x.path))).toBe(false);
  });

  it("confirms a chat line once the bot reports it posted", async () => {
    const id = await goLive();
    let reads = 0;
    fake.on("GET", /\/chat\/req1$/, () => {
      reads += 1;
      return { status: 200, body: { status: reads < 3 ? "queued" : "posted" } };
    });
    const r = await h.call("chat.post", { meeting_id: id, text: "consent", confirm: true });
    expect(r).toMatchObject({ ok: true, delivery: "confirmed" });
    expect(reads).toBe(3);
  });

  it("answers platform_unavailable with the bot's reason when the send failed", async () => {
    const id = await goLive();
    fake.on("GET", /\/chat\/req1$/, {
      status: 200,
      body: { status: "failed", reason: "no_composer" },
    });
    const r = await h.call("chat.post", { meeting_id: id, text: "consent", confirm: true });
    expect(r).toMatchObject({ ok: false, error: { code: "platform_unavailable" } });
    expect((r.error as { message: string }).message).toContain("no_composer");
  });

  it.each([
    ["the bot never settles the send", { status: 200, body: { status: "queued" } }],
    ["Vexa reads the send as unconfirmed", { status: 200, body: { status: "unconfirmed" } }],
    ["this Vexa has no delivery route", { status: 404, body: { detail: "Not Found" } }],
  ])("answers delivery unconfirmed when %s", async (_why, reply) => {
    const id = await goLive();
    fake.on("GET", /\/chat\/req1$/, reply);
    const r = await h.call("chat.post", { meeting_id: id, text: "consent", confirm: true });
    expect(r).toMatchObject({ ok: true, delivery: "unconfirmed" });
  });

  it("answers delivery unconfirmed when Vexa gives no request id", async () => {
    const id = await goLive();
    fake.on("POST", /\/chat$/, { status: 200, body: { status: "queued" } });
    const r = await h.call("chat.post", { meeting_id: id, text: "consent", confirm: true });
    expect(r).toMatchObject({ ok: true, delivery: "unconfirmed" });
  });

  it("refuses a confirm that is not a boolean", async () => {
    const id = await goLive();
    expect(await h.call("chat.post", { meeting_id: id, text: "x", confirm: "yes" })).toMatchObject({
      error: { code: "invalid_argument" },
    });
  });

  it("cannot edit a posted line: Vexa has no edit route", async () => {
    const id = await goLive();
    const posted = await h.call("chat.post", { meeting_id: id, text: "Looking." });
    expect(posted.message_id).toBeUndefined();
    expect(
      await h.call("chat.edit", { meeting_id: id, message_id: "req-1", text: "x" }),
    ).toMatchObject({ error: { code: "platform_unavailable" } });
  });

  it("validates text and the meeting state", async () => {
    const id = await joinMeet();
    expect(await h.call("chat.post", { meeting_id: id, text: "hi" })).toMatchObject({
      error: { code: "not_live" },
    });
    expect(await h.call("chat.post", { meeting_id: id, text: "x".repeat(21) })).toMatchObject({
      error: { code: "invalid_argument" },
    });
    expect(await h.call("chat.post", { meeting_id: id })).toMatchObject({
      error: { code: "invalid_argument" },
    });
    expect(await h.call("chat.post", { meeting_id: "m_nope", text: "x" })).toMatchObject({
      error: { code: "not_found" },
    });
    expect(await h.call("say", { meeting_id: id, text: "x".repeat(1001) })).toMatchObject({
      error: { code: "invalid_argument" },
    });
  });

  it("answers blocked and lobby_timeout for meetings that ended that way, naming the companion", async () => {
    let id = await joinMeet();
    let sse = await openSse(`${h.q.url}/events?meeting_id=${id}`);
    let row = fake.rows[0];
    if (row) row.completion_reason = "platform_join_refused";
    fake.broadcast(status("failed"));
    await until(() => h.q.quorum.registry.get(id)?.state === "blocked");
    await sse.waitFor((e) => e.some((x) => x.type === "state" && x.state === "blocked"));
    expect(sse.events.filter((x) => x.type === "state").at(-1)).toMatchObject({
      state: "blocked",
      reason: "platform_join_refused",
      message: expect.stringContaining('platform "companion"'),
    });
    expect(await h.call("chat.post", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "blocked", message: expect.stringContaining('platform "companion"') },
    });

    id = await joinMeet();
    sse = await openSse(`${h.q.url}/events?meeting_id=${id}`);
    row = fake.rows[0];
    if (row) row.completion_reason = "awaiting_admission_timeout";
    fake.broadcast(status("completed", "abc-defg-hij", row?.id));
    await until(() => h.q.quorum.registry.get(id)?.state === "failed");
    await sse.waitFor((e) => e.some((x) => x.reason === "lobby_timeout"));
    expect(sse.events.filter((x) => x.type === "state").at(-1)).toMatchObject({
      state: "failed",
      reason: "lobby_timeout",
      message: expect.stringContaining("nobody admitted the bot"),
    });
    expect(await h.call("say", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "lobby_timeout", message: expect.stringContaining('platform "companion"') },
    });
  });

  it("speaks only when the bot joined with voice", async () => {
    const id = await goLive();
    expect(await h.call("say", { meeting_id: id, text: "hello" })).toMatchObject({
      error: { code: "platform_unavailable" },
    });
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    expect(await h.call("say", { meeting_id: id, text: "hello" })).toEqual({
      ok: true,
      queued: true,
    });
    expect(fake.requests.find((r) => r.path.endsWith("/speak"))?.body).toEqual({ text: "hello" });
    for (const [s, code] of [
      [404, "platform_unavailable"],
      [409, "platform_unavailable"],
      [429, "rate_limited"],
      [422, "invalid_argument"],
    ] as const) {
      fake.on("POST", /\/speak$/, { status: s, body: { detail: "d" } });
      expect(await h.call("say", { meeting_id: id, text: "hello" })).toMatchObject({
        error: { code },
      });
    }
  });
  it("plays the listening tone, never behind speech, and drops it when it cannot", async () => {
    const id = await goLive();
    // No voice: dropped, nothing sent.
    expect(await h.call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: false });
    expect(fake.requests.filter((r) => r.path.endsWith("/speak"))).toHaveLength(0);
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    // Idle: one speak request with the reserved line, no status polling.
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued" } });
    expect(await h.call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
    const sent = fake.requests.filter((r) => r.path.endsWith("/speak"));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ text: "[[hive:listening-tone]]" });
    // A line being said: the tone is dropped and sends nothing.
    let release = false;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "t1" } });
    fake.on("GET", /\/speak\/t1$/, () => {
      const speaking = !release;
      return {
        status: 200,
        body: speaking ? { status: "speaking" } : { status: "spoken", duration_ms: 900 },
      };
    });
    const said = h.call("say", { meeting_id: id, text: "Here is the answer." });
    await until(() => fake.requests.filter((r) => r.path.endsWith("/speak")).length === 2);
    expect(await h.call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: false });
    expect(fake.requests.filter((r) => r.path.endsWith("/speak"))).toHaveLength(2);
    release = true;
    await said;
    // A bot that refuses it (not admitted) is a dropped tone, not an error.
    fake.on("POST", /\/speak$/, { status: 409, body: { detail: "not admitted" } });
    expect(await h.call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: false });
    // Unknown meeting.
    expect(await h.call("say.tone", { meeting_id: "m_missing" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("plays says strictly one after another and reports the clip's real duration", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    let n = 0;
    fake.on("POST", /\/speak$/, () => ({
      status: 200,
      body: { status: "queued", request_id: `s${++n}` },
    }));
    let reads1 = 0;
    fake.on("GET", /\/speak\/s1$/, () => {
      reads1 += 1;
      return {
        status: 200,
        body: reads1 < 4 ? { status: "speaking" } : { status: "spoken", duration_ms: 1840.4 },
      };
    });
    fake.on("GET", /\/speak\/s2$/, { status: 200, body: { status: "spoken", duration_ms: 610 } });
    const first = h.call("say", { meeting_id: id, text: "One moment." });
    const second = h.call("say", { meeting_id: id, text: "Here is the answer." });
    // This bot reports no first audio: the first read that showed the line speaking stands in.
    expect(await first).toEqual({
      ok: true,
      queued: true,
      duration_ms: 1840,
      first_audio_ms: expect.any(Number),
    });
    expect(await second).toEqual({
      ok: true,
      queued: true,
      duration_ms: 610,
      first_audio_ms: expect.any(Number),
    });
    const order = fake.requests
      .filter((r) => r.path.includes("/speak"))
      .map((r) => `${r.method} ${r.path.replace(/^.*\/speak/, "speak")}`);
    // The second line is sent only once the first was reported spoken.
    expect(order).toEqual([
      "POST speak",
      "GET speak/s1",
      "GET speak/s1",
      "GET speak/s1",
      "GET speak/s1",
      "POST speak",
      "GET speak/s2",
    ]);
  });

  it("resolves a confirm:false say at first audio and keeps the queue on full playback", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    let n = 0;
    fake.on("POST", /\/speak$/, () => ({
      status: 200,
      body: { status: "queued", request_id: `e${++n}` },
    }));
    let reads = 0;
    fake.on("GET", /\/speak\/e1$/, () => {
      reads += 1;
      return {
        status: 200,
        body: reads < 3 ? { status: "speaking" } : { status: "spoken", duration_ms: 800 },
      };
    });
    fake.on("GET", /\/speak\/e2$/, { status: 200, body: { status: "spoken", duration_ms: 500 } });
    const said = h.call("say", { meeting_id: id, text: "One moment.", confirm: false });
    // The answer comes at the first read that shows the line speaking, before it is spoken.
    expect(await said).toEqual({ ok: true, queued: true, first_audio_ms: expect.any(Number) });
    expect(reads).toBe(1);
    // Playback is still in flight: the tone stays dropped and the second line is not sent.
    expect(await h.call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: false });
    const posts = (): number =>
      fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/speak")).length;
    expect(posts()).toBe(1);
    const second = h.call("say", { meeting_id: id, text: "Here is the answer.", confirm: false });
    // The second line is sent only once the first was reported spoken (the queue follows full
    // playback, not the early answer), and its own answer comes at its first read.
    await until(() => posts() === 2);
    expect(await second).toMatchObject({
      ok: true,
      queued: true,
      first_audio_ms: expect.any(Number),
    });
  });

  it("reports first audio, synthesis time and cache use from the playback record", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    let n = 0;
    fake.on("POST", /\/speak$/, () => ({
      status: 200,
      body: { status: "queued", request_id: `f${++n}` },
    }));
    fake.on("GET", /\/speak\/f1$/, {
      status: 200,
      body: {
        status: "spoken",
        duration_ms: 900,
        first_audio_ms: 412.6,
        synth_ms: 380,
        cached: false,
      },
    });
    expect(await h.call("say", { meeting_id: id, text: "One moment." })).toEqual({
      ok: true,
      queued: true,
      duration_ms: 900,
      first_audio_ms: 413,
      synth_ms: 380,
      cached: false,
    });
    fake.on("GET", /\/speak\/f2$/, {
      status: 200,
      body: { status: "spoken", first_audio_ms: 3, synth_ms: 0, cached: true },
    });
    expect(await h.call("say", { meeting_id: id, text: "One moment." })).toEqual({
      ok: true,
      queued: true,
      first_audio_ms: 3,
      synth_ms: 0,
      cached: true,
    });

    // Without the bot's own figure: the time until the record first read speaking, not until
    // it read spoken. Fields of the wrong type are left out.
    const queuedReads = 2;
    const speakingReads = 3;
    let reads = 0;
    let speakingAt = 0;
    fake.on("GET", /\/speak\/f3$/, () => {
      reads += 1;
      if (reads <= queuedReads) return { status: 200, body: { status: "queued" } };
      if (reads === queuedReads + 1) speakingAt = Date.now();
      return {
        status: 200,
        body:
          reads <= queuedReads + speakingReads
            ? { status: "speaking" }
            : { status: "spoken", first_audio_ms: "soon", synth_ms: -1, cached: "yes" },
      };
    });
    const started = Date.now();
    const r = await h.call("say", { meeting_id: id, text: "Here it is." });
    const total = Date.now() - started;
    expect(r).toEqual({ ok: true, queued: true, first_audio_ms: expect.any(Number) });
    const slackMs = 15;
    expect(r.first_audio_ms as number).toBeLessThanOrEqual(speakingAt - started + slackMs);
    expect(r.first_audio_ms as number).toBeLessThan(total);
    expect(reads).toBe(queuedReads + speakingReads + 1);
  });

  it("answers platform_unavailable to a confirm:false say that failed before first audio", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "q1" } });
    let reads = 0;
    fake.on("GET", /\/speak\/q1$/, () => {
      reads += 1;
      return {
        status: 200,
        body: reads < 2 ? { status: "queued" } : { status: "failed", reason: "mic_muted" },
      };
    });
    expect(await h.call("say", { meeting_id: id, text: "One moment.", confirm: false })).toEqual({
      ok: false,
      error: { code: "platform_unavailable", message: "the line was not spoken: mic_muted" },
    });
  });

  it("answers platform_unavailable naming the bot's reason when a line was not spoken", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "m1" } });
    fake.on("GET", /\/speak\/m1$/, {
      status: 200,
      body: { status: "failed", reason: "mic_muted" },
    });
    const r = await h.call("say", { meeting_id: id, text: "Betty is taking notes." });
    expect(r).toEqual({
      ok: false,
      error: { code: "platform_unavailable", message: "the line was not spoken: mic_muted" },
    });
    // A refusal at the speak route itself passes the bot's detail through the same code.
    fake.on("POST", /\/speak$/, { status: 409, body: { detail: "mic_muted" } });
    expect(await h.call("say", { meeting_id: id, text: "again" })).toEqual({
      ok: false,
      error: { code: "platform_unavailable", message: "speak is not available: mic_muted" },
    });
    // A failed line does not block the next one.
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", duration_ms: 900 } });
    expect(await h.call("say", { meeting_id: id, text: "next" })).toEqual({
      ok: true,
      queued: true,
      duration_ms: 900,
    });
  });

  it.each([
    ["this Vexa has no playback route", { status: 404, body: { detail: "Not Found" } }],
    ["the bot never settles the line", { status: 200, body: { status: "speaking" } }],
    ["Vexa reads an unknown status", { status: 200, body: { status: "mystery" } }],
  ])("resolves without a duration when %s", async (_why, reply) => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "u1" } });
    fake.on("GET", /\/speak\/u1$/, reply);
    expect(await h.call("say", { meeting_id: id, text: "hello" })).toEqual({
      ok: true,
      queued: true,
    });
  });

  it("say.cancel stops the line the bot is speaking and drops the lines queued behind it", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    let n = 0;
    fake.on("POST", /\/speak$/, () => ({
      status: 200,
      body: { status: "queued", request_id: `c${++n}` },
    }));
    let stopSent = false;
    fake.on("DELETE", /\/speak$/, () => {
      stopSent = true;
      return { status: 200, body: { status: "stop_sent", bots: 1 } };
    });
    // The bot keeps the line speaking until the stop reaches it, then reports what it played.
    let reads1 = 0;
    fake.on("GET", /\/speak\/c1$/, () => {
      reads1 += 1;
      return {
        status: 200,
        body: stopSent ? { status: "spoken", duration_ms: 420 } : { status: "speaking" },
      };
    });
    const first = h.call("say", { meeting_id: id, text: "Here is a long answer." });
    const second = h.call("say", { meeting_id: id, text: "And more." });
    await until(() => reads1 > 0);
    expect(await h.call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 2 });
    expect(await first).toEqual({ ok: true, queued: true, cancelled: true });
    expect(await second).toEqual({ ok: true, queued: true, cancelled: true });
    // Nothing left to stop: a second call cancels nothing and sends no stop.
    expect(await h.call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 0 });
    // A say sent after the call plays normally, once the stopped line has settled.
    fake.on("GET", /\/speak\/c2$/, { status: 200, body: { status: "spoken", duration_ms: 300 } });
    expect(await h.call("say", { meeting_id: id, text: "Go ahead." })).toMatchObject({
      ok: true,
      queued: true,
      duration_ms: 300,
    });
    const calls = fake.requests
      .filter((r) => /\/speak(\/|$)/.test(r.path) && !(r.method === "GET" && /c1$/.test(r.path)))
      .map((r) => `${r.method} ${r.path.replace(/^.*\/speak/, "speak")}`);
    // The queued line was never sent; the stop went out once.
    expect(calls).toEqual(["POST speak", "DELETE speak", "POST speak", "GET speak/c2"]);
  });

  it("settles a line the bot dropped on a stop as cancelled, not as a failure", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "d1" } });
    fake.on("GET", /\/speak\/d1$/, {
      status: 200,
      body: { status: "failed", reason: "stopped" },
    });
    expect(await h.call("say", { meeting_id: id, text: "One moment.", confirm: false })).toEqual({
      ok: true,
      queued: true,
      cancelled: true,
    });
  });

  it.each([
    ["this Vexa has no stop route", { status: 404, body: { detail: "Not Found" } }],
    ["no bot heard the stop", { status: 200, body: { status: "stop_sent", bots: 0 } }],
    ["the stop route fails", { status: 503, body: { detail: "bot command bus unavailable" } }],
  ])("lets the line play on and cancels nothing when %s", async (_why, reply) => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "p1" } });
    fake.on("DELETE", /\/speak$/, reply);
    let reads = 0;
    fake.on("GET", /\/speak\/p1$/, () => {
      reads += 1;
      return {
        status: 200,
        body: reads < 3 ? { status: "speaking" } : { status: "spoken", duration_ms: 700 },
      };
    });
    const said = h.call("say", { meeting_id: id, text: "Still talking." });
    await until(() => reads > 0);
    expect(await h.call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 0 });
    expect(await said).toMatchObject({ ok: true, queued: true, duration_ms: 700 });
  });

  it("passes voice_id through as the per-speak voice and validates it", async () => {
    expect(
      await h.call("meeting.join", { url: MEET, display_name: "Hive", voice_id: "x".repeat(101) }),
    ).toMatchObject({
      error: { code: "invalid_argument", message: expect.stringContaining("voice_id") },
    });
    expect(
      await h.call("meeting.join", { url: MEET, display_name: "Hive", voice_id: 7 }),
    ).toMatchObject({ error: { code: "invalid_argument" } });
    const id = await joinMeet({ voice: true, voice_id: "af_bella" });
    expect(
      fake.requests.find((r) => r.method === "POST" && r.path === "/bots")?.body,
    ).not.toHaveProperty("voice_id");
    fake.broadcast(status("active"));
    await until(() => h.q.quorum.registry.get(id)?.state === "live");
    expect(await h.call("say", { meeting_id: id, text: "hi" })).toMatchObject({ ok: true });
    expect(fake.requests.find((r) => r.path.endsWith("/speak"))?.body).toEqual({
      text: "hi",
      voice: "af_bella",
    });
  });
});

describe("meeting.leave, meeting.delete and status", () => {
  it("leaves once and treats a vanished bot as already gone", async () => {
    const id = await goLive();
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    expect(
      fake.requests.filter((r) => r.method === "DELETE" && r.path.startsWith("/bots/")).length,
    ).toBe(1);
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    expect(
      fake.requests.filter((r) => r.method === "DELETE" && r.path.startsWith("/bots/")).length,
    ).toBe(1);

    const id2 = await joinMeet();
    fake.on("DELETE", /^\/bots\//, { status: 404, body: { detail: "gone" } });
    expect(await h.call("meeting.leave", { meeting_id: id2 })).toEqual({
      ok: true,
      state: "ended",
    });
    const id3 = await joinMeet();
    fake.on("DELETE", /^\/bots\//, { status: 500, body: { detail: "boom" } });
    expect(await h.call("meeting.leave", { meeting_id: id3 })).toMatchObject({
      error: { code: "upstream_error" },
    });
    expect(await h.call("meeting.leave", { meeting_id: "m_x" })).toMatchObject({
      error: { code: "not_found" },
    });
  });

  it("waits on leave for a line still being spoken, then stops the bot", async () => {
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "L1" } });
    const spokenAtRead = 5;
    let reads = 0;
    fake.on("GET", /\/speak\/L1$/, () => {
      reads += 1;
      return {
        status: 200,
        body: reads < spokenAtRead ? { status: "speaking" } : { status: "spoken" },
      };
    });
    const saying = h.call("say", { meeting_id: id, text: "Leaving now." });
    await until(() => fake.requests.some((r) => r.method === "POST" && r.path.endsWith("/speak")));
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    expect(await saying).toMatchObject({ ok: true });
    const order = fake.requests
      .filter((r) => r.path.includes("/speak") || r.method === "DELETE")
      .map(
        (r) => `${r.method} ${r.path.replace(/^.*\/speak/, "speak").replace(/^\/bots.*/, "bot")}`,
      );
    // The bot is stopped only after the line was reported spoken.
    expect(order).toEqual([
      "POST speak",
      ...Array.from({ length: spokenAtRead }, () => "GET speak/L1"),
      "DELETE bot",
    ]);
  });

  it("waits on leave for the last unconfirmed chat line to be delivered", async () => {
    const id = await goLive();
    const postedAtRead = 4;
    let reads = 0;
    fake.on("GET", /\/chat\/req1$/, () => {
      reads += 1;
      return { status: 200, body: { status: reads < postedAtRead ? "queued" : "posted" } };
    });
    expect(await h.call("chat.post", { meeting_id: id, text: "Leaving now." })).toMatchObject({
      delivery: "unconfirmed",
    });
    expect(reads).toBe(0);
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    const order = fake.requests
      .filter((r) => /\/chat\//.test(r.path) || r.method === "DELETE")
      .map((r) => r.method);
    expect(order).toEqual([...Array.from({ length: postedAtRead }, () => "GET"), "DELETE"]);
  });

  it("leaves all the same when the last chat line failed", async () => {
    const id = await goLive();
    fake.on("GET", /\/chat\/req1$/, { status: 200, body: { status: "failed", reason: "gone" } });
    await h.call("chat.post", { meeting_id: id, text: "Leaving now." });
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    expect(fake.requests.filter((r) => /\/chat\//.test(r.path))).toHaveLength(1);
  });

  it("does not wait on leave for a chat line that chat.post already confirmed", async () => {
    const id2 = await goLive();
    // Posted, then posted again with confirm: the delivery was already awaited by chat.post.
    await h.call("chat.post", { meeting_id: id2, text: "first" });
    expect(
      await h.call("chat.post", { meeting_id: id2, text: "second", confirm: true }),
    ).toMatchObject({ delivery: "confirmed" });
    const before = fake.requests.filter((r) => /\/chat\//.test(r.path)).length;
    expect(await h.call("meeting.leave", { meeting_id: id2 })).toEqual({
      ok: true,
      state: "ended",
    });
    expect(fake.requests.filter((r) => /\/chat\//.test(r.path))).toHaveLength(before);
  });

  it("bounds the wait on leave by QUORUM_LEAVE_DRAIN_TIMEOUT_MS", async () => {
    const drainMs = 100;
    await restart({
      QUORUM_LEAVE_DRAIN_TIMEOUT_MS: String(drainMs),
      QUORUM_SAY_CONFIRM_TIMEOUT_MS: "3000",
      QUORUM_CHAT_CONFIRM_TIMEOUT_MS: "3000",
    });
    const id = await goLive();
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "B1" } });
    let spoken = false;
    fake.on("GET", /\/speak\/B1$/, () => ({
      status: 200,
      body: { status: spoken ? "spoken" : "speaking" },
    }));
    fake.on("GET", /\/chat\/req1$/, () => ({
      status: 200,
      body: { status: spoken ? "posted" : "queued" },
    }));
    await h.call("chat.post", { meeting_id: id, text: "Leaving now." });
    let said = false;
    const saying = h.call("say", { meeting_id: id, text: "Leaving now." }).then((r) => {
      said = true;
      return r;
    });
    await until(() => fake.requests.some((r) => r.method === "POST" && r.path.endsWith("/speak")));
    const started = Date.now();
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    // Timers may fire a millisecond early.
    expect(Date.now() - started).toBeGreaterThanOrEqual(drainMs - 5);
    // Neither the line nor the chat delivery had settled: the leave did not wait for them.
    expect(said).toBe(false);
    expect(fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
    // Let the abandoned reads settle before the next test.
    spoken = true;
    expect(await saying).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 40));
  });

  it("does not wait at all with QUORUM_LEAVE_DRAIN_TIMEOUT_MS=0", async () => {
    await restart({ QUORUM_LEAVE_DRAIN_TIMEOUT_MS: "0" });
    const id = await goLive();
    fake.on("GET", /\/chat\/req1$/, { status: 200, body: { status: "queued" } });
    await h.call("chat.post", { meeting_id: id, text: "Leaving now." });
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    expect(fake.requests.some((r) => /\/chat\//.test(r.path))).toBe(false);
  });

  it("keeps the state of a meeting that ended while a leave was waiting", async () => {
    const id = await goLive();
    const sse = await openSse(`${h.q.url}/events?meeting_id=${id}`);
    const live = h.q.quorum.registry.get(id);
    if (live) live.voice = true;
    fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "E1" } });
    let spoken = false;
    fake.on("GET", /\/speak\/E1$/, () => ({
      status: 200,
      body: { status: spoken ? "spoken" : "speaking" },
    }));
    const saying = h.call("say", { meeting_id: id, text: "Leaving now." });
    await until(() => fake.requests.some((r) => r.method === "POST" && r.path.endsWith("/speak")));
    const leaving = h.call("meeting.leave", { meeting_id: id });
    // Everyone else left and Vexa ended the meeting while the leave waited for the line.
    fake.rows.forEach((r) => {
      r.status = "completed";
      r.completion_reason = "left_alone";
    });
    fake.broadcast(status("completed"));
    await until(() => h.q.quorum.registry.get(id)?.terminal === true);
    const reason = h.q.quorum.registry.get(id)?.reason;
    spoken = true;
    expect(await leaving).toEqual({ ok: true, state: "ended" });
    await saying;
    expect(h.q.quorum.registry.get(id)?.reason).toBe(reason);
    expect(fake.requests.some((r) => r.method === "DELETE")).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(sse.events.filter((e) => e.type === "state" && e.state === "ended")).toHaveLength(1);
    sse.close();
  });

  it("deletes upstream, forgets the meeting and closes its event stream", async () => {
    const id = await goLive();
    const sse = await openSse(`${h.q.url}/events?meeting_id=${id}`);
    await sse.waitFor((e) => e.length > 0);
    expect(await h.call("meeting.delete", { meeting_id: id })).toEqual({ ok: true, deleted: true });
    expect(
      fake.requests.some(
        (r) => r.method === "DELETE" && r.path === "/meetings/google_meet/abc-defg-hij",
      ),
    ).toBe(true);
    expect(
      fake.requests.some(
        (r) => r.method === "DELETE" && r.path === "/bots/google_meet/abc-defg-hij",
      ),
    ).toBe(true);
    expect(await h.call("meeting.status", { meeting_id: id })).toMatchObject({
      error: { code: "not_found" },
    });
    expect(await h.call("transcript.read", { meeting_id: id })).toMatchObject({
      error: { code: "not_found" },
    });
    sse.close();
  });

  it("treats a 404 on delete as nothing left to erase, and reports other failures", async () => {
    let id = await goLive();
    await h.call("meeting.leave", { meeting_id: id });
    fake.on("DELETE", /^\/meetings\//, { status: 404, body: { detail: "none" } });
    expect(await h.call("meeting.delete", { meeting_id: id })).toEqual({ ok: true, deleted: true });
    id = await goLive();
    fake.on("DELETE", /^\/meetings\//, { status: 500, body: { detail: "db down" } });
    expect(await h.call("meeting.delete", { meeting_id: id })).toMatchObject({
      error: { code: "upstream_error" },
    });
  });

  it("refreshes over REST while the live feed is down, and after reconnecting", async () => {
    const id = await joinMeet();
    fake.rejectWs = true;
    fake.dropSockets();
    await until(() => fake.sockets.size === 0);
    const row = fake.rows[0];
    if (row) row.status = "awaiting_admission";
    expect(await h.call("meeting.status", { meeting_id: id })).toMatchObject({
      ok: true,
      state: "lobby",
    });
    fake.on("GET", /^\/bots/, { status: 500 });
    expect(await h.call("meeting.status", { meeting_id: id })).toMatchObject({
      ok: true,
      state: "lobby",
    });
    fake.reset();
    if (row) row.status = "active";
    fake.rejectWs = false;
    await until(() => h.q.quorum.registry.get(id)?.state === "live", 5000);
    expect(fake.subscribeFrames.at(-1)).toMatchObject({ action: "subscribe" });
  });

  it("retries a failed reconnect resync once before warning", async () => {
    await restart({ QUORUM_VEXA_RESYNC_RETRY_MS: "10" });
    const id = await goLive();
    const row = fake.rows[0];
    if (row) row.status = "completed";
    // The first read after the reconnect fails; the retry must still land the new state.
    let reads = 0;
    fake.on("GET", /^\/bots/, () =>
      ++reads === 1 ? { status: 500, body: { detail: "db down" } } : undefined,
    );
    fake.dropSockets();
    await until(() => h.q.quorum.registry.get(id)?.state === "ended", 5000);
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  it("warns, naming the meeting, when the reconnect resync fails twice", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    await restart(
      { QUORUM_VEXA_RESYNC_RETRY_MS: "10" },
      { ...silentLogger, warn: (msg, fields) => warns.push({ msg, fields }) },
    );
    const id = await goLive();
    fake.on("GET", /^\/bots/, { status: 500, body: { detail: "db down" } });
    fake.dropSockets();
    await until(() => warns.some((w) => w.msg === "vexa: resync failed"));
    expect(warns.find((w) => w.msg === "vexa: resync failed")?.fields).toMatchObject({
      platform: "google_meet",
      native_meeting_id: "abc-defg-hij",
      meeting_id: id,
    });
    // Nothing moved the state, but the log now names the stale meeting.
    expect(h.q.quorum.registry.get(id)?.state).toBe("live");
  });
});

describe("tool surface", () => {
  it("lists the fourteen tools and rejects unknown ones", async () => {
    const tools = await h.raw.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([
      "meeting.join",
      "meeting.leave",
      "meeting.schedule",
      "schedule.list",
      "schedule.cancel",
      "meeting.status",
      "transcript.read",
      "chat.post",
      "chat.edit",
      "say",
      "say.tone",
      "say.cancel",
      "say.prewarm",
      "meeting.delete",
    ]);
    const prewarm = tools.tools.find((t) => t.name === "say.prewarm");
    expect(prewarm?.inputSchema).toMatchObject({
      required: ["meeting_id", "texts"],
      properties: { texts: { type: "array", items: { type: "string" } } },
    });
    // Vexa synthesizes its own speech: there is nothing for quorum to prepare.
    const id = await goLive();
    expect(await h.call("say.prewarm", { meeting_id: id, texts: ["Leaving now."] })).toEqual({
      ok: true,
      queued: 0,
    });
    // Nothing is being said: barge-in cancels nothing and sends no stop.
    expect(await h.call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 0 });
    expect(fake.requests.some((r) => r.method === "DELETE" && r.path.endsWith("/speak"))).toBe(
      false,
    );
    const res = await h.raw.callTool({ name: "meeting.nope", arguments: {} });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    expect(JSON.parse((res.content as { text: string }[])[0]?.text ?? "{}")).toMatchObject({
      ok: false,
    });
  });
});
