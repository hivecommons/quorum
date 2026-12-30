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

  it("names the meeting a failed status refresh answered stale for", async () => {
    const lines: Line[] = [];
    const log: Logger = {
      ...silentLogger,
      info: (msg, fields) => lines.push({ level: "info", msg, fields }),
      warn: (msg, fields) => lines.push({ level: "warn", msg, fields }),
    };
    await h.close();
    h = await start({}, log);

    // The feed is down and the REST read it falls back to fails: meeting.status still answers
    // from the live feed, and the tool call logs ok — so the warn is the only record, and the
    // Vexa error string names no meeting (routeOf scrubs the platform and native id).
    const id = await joinMeet();
    fake.on("GET", /^\/bots/, { status: 500, body: { detail: "gateway down" } });
    fake.rejectWs = true;
    fake.dropSockets();
    await until(() => fake.sockets.size === 0);
    expect(await h.call("meeting.status", { meeting_id: id })).toMatchObject({ ok: true });
    expect(
      lines.find((l) => l.msg === "status refresh failed; answering from the live feed")?.fields,
    ).toMatchObject({
      meeting_id: id,
      platform: "google_meet",
    });
    expect(
      lines.find((l) => l.msg === "tool call" && l.fields?.tool === "meeting.status")?.fields,
    ).toMatchObject({ meeting_id: id, ok: true });
    fake.rejectWs = false;
  });
});

describe("tool surface", () => {
  it("lists the sixteen tools and rejects unknown ones", async () => {
    const tools = await h.raw.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([
      "meeting.join",
      "meeting.leave",
      "meeting.schedule",
      "schedule.list",
      "schedule.cancel",
      "meeting.status",
      "meeting.list",
      "transcript.read",
      "chat.read",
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
