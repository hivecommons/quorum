import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger, type Logger } from "../src/log.js";
import { FakeVexa, type FakeReply } from "./helpers/fakeVexa.js";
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

  it("stops the bot of a meeting left while its join was in flight", async () => {
    // Hold POST /bots until the leave has answered: the meeting is registered before the
    // adapter joins, so the leave finds it, but its stop answers 404 — the bot does not exist
    // yet. The join then resumes with the bot created (#367).
    let answerJoin: ((reply: undefined) => void) | undefined;
    fake.on("POST", /^\/bots$/, () => new Promise<undefined>((resolve) => (answerJoin = resolve)));
    const joining = h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    await until(() => fake.requests.some((r) => r.method === "POST" && r.path === "/bots"));
    const id = h.q.quorum.registry.all()[0]?.id as string;
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    answerJoin?.(undefined);
    expect(await joining).toMatchObject({
      ok: true,
      meeting_id: id,
      platform: "google_meet",
      state: "ended",
    });
    expect(h.q.quorum.registry.get(id)).toMatchObject({ state: "ended", reason: "left" });
    // The leave's 404 stop, then the join stopping the bot it created: the bot is gone, and
    // the row Vexa holds shows the stop reached it.
    const stops = () =>
      fake.requests.filter(
        (r) => r.method === "DELETE" && r.path === "/bots/google_meet/abc-defg-hij",
      );
    expect(stops()).toHaveLength(2);
    expect(fake.rows[0]).toMatchObject({ status: "stopping" });
    // The join subscribed the ended meeting to nothing, and a further leave is a no-op.
    expect(fake.subscribeFrames).toHaveLength(0);
    expect(fake.sockets.size).toBe(0);
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    expect(stops()).toHaveLength(2);
  });

  it("warns and keeps the ended meeting when a join cannot stop a left meeting's bot", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    await restart({}, { ...silentLogger, warn: (msg, fields) => warns.push({ msg, fields }) });
    let answerJoin: ((reply: undefined) => void) | undefined;
    fake.on("POST", /^\/bots$/, () => new Promise<undefined>((resolve) => (answerJoin = resolve)));
    const joining = h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    await until(() => fake.requests.some((r) => r.method === "POST" && r.path === "/bots"));
    const id = h.q.quorum.registry.all()[0]?.id as string;
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    fake.on("DELETE", /^\/bots\//, { status: 500, body: { detail: "boom" } });
    answerJoin?.(undefined);
    expect(await joining).toMatchObject({ ok: true, meeting_id: id, state: "ended" });
    expect(h.q.quorum.registry.get(id)).toMatchObject({ state: "ended", reason: "left" });
    expect(warns).toContainEqual(
      expect.objectContaining({
        msg: "vexa: could not stop the bot of a meeting that ended while joining",
        fields: expect.objectContaining({ meeting_id: id }),
      }),
    );
  });

  it("leaves the bot to a rejoined meeting when the left join then gets 409", async () => {
    // Only the first POST /bots is held; the rejoin's falls through and creates the bot.
    let answerJoin: ((reply: FakeReply) => void) | undefined;
    fake.on("POST", /^\/bots$/, () =>
      answerJoin ? undefined : new Promise<FakeReply>((resolve) => (answerJoin = resolve)),
    );
    const joining = h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    await until(() => answerJoin !== undefined);
    const first = h.q.quorum.registry.all()[0]?.id as string;
    await h.call("meeting.leave", { meeting_id: first });
    const second = await h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    expect(second.meeting_id).not.toBe(first);
    answerJoin?.({ status: 409, body: { detail: "A bot is already running" } });
    expect(await joining).toMatchObject({ ok: true, meeting_id: first, state: "ended" });
    // Only the leave's stop: the bot is the rejoined meeting's now.
    expect(fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
    expect(fake.rows[0]).toMatchObject({ status: "requested" });
  });

  it("erases the row a join creates after its meeting was deleted", async () => {
    let answerJoin: ((reply: undefined) => void) | undefined;
    fake.on("POST", /^\/bots$/, () => new Promise<undefined>((resolve) => (answerJoin = resolve)));
    const joining = h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    await until(() => answerJoin !== undefined);
    const id = h.q.quorum.registry.all()[0]?.id as string;
    expect(await h.call("meeting.delete", { meeting_id: id })).toEqual({ ok: true, deleted: true });
    const before = fake.requests.length;
    answerJoin?.(undefined);
    await joining;
    expect(fake.requests.slice(before).map((r) => `${r.method} ${r.path}`)).toEqual([
      "DELETE /bots/google_meet/abc-defg-hij",
      "DELETE /meetings/google_meet/abc-defg-hij",
    ]);
  });

  it("does not erase a deleted meeting's link once it was joined again", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    await restart({}, { ...silentLogger, warn: (msg, fields) => warns.push({ msg, fields }) });
    let answerJoin: ((reply: FakeReply) => void) | undefined;
    fake.on("POST", /^\/bots$/, () =>
      answerJoin ? undefined : new Promise<FakeReply>((resolve) => (answerJoin = resolve)),
    );
    const joining = h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    await until(() => answerJoin !== undefined);
    const first = h.q.quorum.registry.all()[0]?.id as string;
    await h.call("meeting.delete", { meeting_id: first });
    await h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    const before = fake.requests.length;
    answerJoin?.({ status: 409, body: { detail: "A bot is already running" } });
    await joining;
    // The row and the bot are the second meeting's now: neither is deleted.
    expect(fake.requests.slice(before).filter((r) => r.method === "DELETE")).toEqual([]);
    expect(warns).toContainEqual(
      expect.objectContaining({
        msg: "vexa: a deleted meeting's link was joined again, not erasing it",
        fields: expect.objectContaining({ meeting_id: first }),
      }),
    );
  });

  it("warns when a join cannot erase the row of a deleted meeting", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    await restart({}, { ...silentLogger, warn: (msg, fields) => warns.push({ msg, fields }) });
    let answerJoin: ((reply: undefined) => void) | undefined;
    fake.on("POST", /^\/bots$/, () => new Promise<undefined>((resolve) => (answerJoin = resolve)));
    const joining = h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    await until(() => answerJoin !== undefined);
    const id = h.q.quorum.registry.all()[0]?.id as string;
    await h.call("meeting.delete", { meeting_id: id });
    fake.on("DELETE", /^\/meetings\//, { status: 500, body: { detail: "boom" } });
    answerJoin?.(undefined);
    expect(await joining).toMatchObject({ ok: true, meeting_id: id, state: "ended" });
    expect(warns).toContainEqual(
      expect.objectContaining({
        msg: "vexa: could not erase a meeting that was deleted while joining",
        fields: expect.objectContaining({ meeting_id: id }),
      }),
    );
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

  it("leaves all the same when the last chat line failed, and logs it", async () => {
    const warns: [string, unknown][] = [];
    await restart({}, { ...silentLogger, warn: (msg, fields) => void warns.push([msg, fields]) });
    const id = await goLive();
    fake.on("GET", /\/chat\/req1$/, { status: 200, body: { status: "failed", reason: "gone" } });
    await h.call("chat.post", { meeting_id: id, text: "Leaving now." });
    expect(await h.call("meeting.leave", { meeting_id: id })).toEqual({ ok: true, state: "ended" });
    expect(fake.requests.filter((r) => /\/chat\//.test(r.path))).toHaveLength(1);
    expect(warns).toContainEqual([
      "vexa: the last chat line was not posted before leaving",
      { meeting_id: id, error: expect.stringContaining("gone") as string },
    ]);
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
    const warns: [string, unknown][] = [];
    await restart(
      {
        QUORUM_LEAVE_DRAIN_TIMEOUT_MS: String(drainMs),
        QUORUM_SAY_CONFIRM_TIMEOUT_MS: "3000",
        QUORUM_CHAT_CONFIRM_TIMEOUT_MS: "3000",
      },
      { ...silentLogger, warn: (msg, fields) => void warns.push([msg, fields]) },
    );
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
    expect(warns).toContainEqual([
      "leave did not wait for pending speech or chat to finish",
      { meeting_id: id, platform: "google_meet", waited_ms: drainMs },
    ]);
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
    // Deleting the only meeting closes the feed: wait for it to go before joining again, or
    // goLive sends its frame to the dying socket.
    await fresh();
    fake.requests.length = 0;
    resetFeedSync();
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
    // And /metrics counts it, so the in-process watcher and a scraper can alert on it (#522).
    const metrics = await (
      await fetch(`${h.q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain("\nquorum_vexa_resync_failures_total 1\n");
  });
});
