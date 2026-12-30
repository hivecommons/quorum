import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { silentLogger, type Logger } from "../src/log.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import {
  openSse,
  recordingLogger,
  startHarness,
  tempDir,
  TOKEN,
  until,
  writeSecret,
  type Harness,
  type RecordedLine,
} from "./helpers/harness.js";

const fake = new FakeVexa();
let h: Harness;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.stop());

/** This harness's log lines, so joinMeet can wait for the feed-open resync's debug line. */
const logLines: RecordedLine[] = [];
/** Whether this harness's feed has opened and its first resync has been applied. */
let feedSynced = false;

/** Clears the resync wait state, so the next join waits for a fresh feed-open resync. */
function resetFeedSync(): void {
  logLines.length = 0;
  feedSynced = false;
}

function start(env: Record<string, string> = {}, log: Logger = silentLogger): Promise<Harness> {
  resetFeedSync();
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
    recordingLogger(logLines, log),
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
    // The feed opens on a harness's first join, and the adapter then resyncs every live meeting
    // by reading its bot row over REST and applying the row's status. Wait for that apply to
    // land before a test sends frames, or it could undo them: the fixed sleep this replaced let
    // the read land after the frame under CI load and turned goLive's wait into a timeout (#537).
    await until(() => logLines.some((l) => l.msg === "vexa: resync applied"));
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

describe("chat.post", () => {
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

  it("names the meeting when the chat delivery record cannot be read", async () => {
    const warns: Record<string, unknown>[] = [];
    await h.close();
    await fresh();
    h = await start(
      {},
      { ...silentLogger, warn: (msg, fields) => warns.push({ msg, ...(fields ?? {}) }) },
    );
    const id = await goLive();
    // The read fails on a route this Vexa has (a 404 is the "no route" case, answered
    // unconfirmed without a warn): the confirm path reaches this line directly, so the
    // warn is the only record of the failed read and must name the meeting.
    fake.on("GET", /\/chat\/req1$/, { status: 503, body: { detail: "gateway down" } });
    const r = await h.call("chat.post", { meeting_id: id, text: "consent", confirm: true });
    expect(r).toMatchObject({ ok: true, delivery: "unconfirmed" });
    expect(warns.find((w) => w.msg === "chat delivery could not be read")).toMatchObject({
      meeting_id: id,
      error: expect.any(String),
    });
  });

  it("counts each delivery verdict and warns once a minute about a confirm that missed", async () => {
    const warns: Record<string, unknown>[] = [];
    await h.close();
    await fresh();
    h = await start(
      {},
      { ...silentLogger, warn: (msg, fields) => warns.push({ msg, ...(fields ?? {}) }) },
    );
    const id = await goLive();
    const post = (extra: Record<string, unknown> = {}) =>
      h.call("chat.post", { meeting_id: id, text: "consent", ...extra });
    const unconfirmed = () =>
      warns.filter((w) => w.msg === "chat line not confirmed by the platform");
    const warn = {
      msg: "chat line not confirmed by the platform",
      meeting_id: id,
      platform: "google_meet",
    };

    // Without confirm nothing was checked, so the line is counted but not warned about.
    await post();
    expect(unconfirmed()).toEqual([]);

    fake.on("GET", /\/chat\/req1$/, { status: 200, body: { status: "queued" } });
    await post({ confirm: true });
    await post({ confirm: true });
    expect(unconfirmed()).toEqual([warn]);

    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61_000);
    try {
      await post({ confirm: true });
    } finally {
      clock.mockRestore();
    }
    expect(unconfirmed()).toEqual([warn, warn]);

    fake.on("GET", /\/chat\/req1$/, { status: 200, body: { status: "posted" } });
    await post({ confirm: true });
    // A failed send is a tool error, not a delivery verdict.
    fake.on("GET", /\/chat\/req1$/, { status: 200, body: { status: "failed" } });
    await post({ confirm: true });

    const metrics = await (
      await fetch(`${h.q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain(
      'quorum_chat_lines_total{platform="google_meet",delivery="unconfirmed"} 4\n',
    );
    expect(metrics).toContain(
      'quorum_chat_lines_total{platform="google_meet",delivery="confirmed"} 1\n',
    );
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
});
