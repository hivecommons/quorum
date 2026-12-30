import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger, type Logger } from "../src/log.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import {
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

describe("say", () => {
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
    // The two chimes sent to the bot count; the deliberate skips do not.
    const metrics = await (
      await fetch(h.q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_say_tones_total{platform="vexa",outcome="played"} 1');
    expect(metrics).toContain('quorum_say_tones_total{platform="vexa",outcome="dropped"} 1');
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
    await h.close(); // a longer confirm timeout, for the slow read sequence below
    await fresh();
    h = await start({ QUORUM_SAY_CONFIRM_TIMEOUT_MS: "5000" });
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
    // Enough reads that "spoken" comes well after the slack below, even on a busy runner.
    const speakingReads = 20;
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
    const slackMs = 100;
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

  describe("log lines name the meeting", () => {
    interface Line {
      level: string;
      msg: string;
      fields?: Record<string, unknown>;
    }

    /** Restarts the harness with a capturing logger and returns what it logged. */
    async function captureLog(): Promise<Line[]> {
      const lines: Line[] = [];
      const log: Logger = {
        ...silentLogger,
        info: (msg, fields) => lines.push({ level: "info", msg, fields }),
        warn: (msg, fields) => lines.push({ level: "warn", msg, fields }),
      };
      await h.close();
      await fresh();
      h = await start({}, log);
      return lines;
    }

    it("names the meeting and the request when the playback record cannot be read", async () => {
      const lines = await captureLog();
      const id = await goLive();
      const live = h.q.quorum.registry.get(id);
      if (live) live.voice = true;
      fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "r1" } });
      fake.on("GET", /\/speak\/r1$/, { status: 503, body: { detail: "gateway down" } });
      // The read fails on a route this Vexa has (a 404 is the "no route" case, logged nowhere):
      // the say resolves unconfirmed and the warn is the only record of the failed read.
      expect(await h.call("say", { meeting_id: id, text: "hello" })).toEqual({
        ok: true,
        queued: true,
      });
      expect(
        lines.find((l) => l.msg === "speech playback could not be read")?.fields,
      ).toMatchObject({ meeting_id: id, request_id: "r1" });
    });

    it("names the meeting when a queued line fails after its first audio", async () => {
      const lines = await captureLog();
      const id = await goLive();
      const live = h.q.quorum.registry.get(id);
      if (live) live.voice = true;
      fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "a1" } });
      let reads = 0;
      fake.on("GET", /\/speak\/a1$/, () => {
        reads += 1;
        return {
          status: 200,
          body: reads === 1 ? { status: "speaking" } : { status: "failed", reason: "mic_muted" },
        };
      });
      expect(
        await h.call("say", { meeting_id: id, text: "One moment.", confirm: false }),
      ).toMatchObject({ ok: true, queued: true, first_audio_ms: expect.any(Number) });
      // The caller was already answered at first audio; the failure is only in the log.
      await until(() => lines.some((l) => l.msg === "a queued line failed after its first audio"));
      expect(
        lines.find((l) => l.msg === "a queued line failed after its first audio")?.fields,
      ).toMatchObject({ meeting_id: id });
    });

    it("names the meeting on the barge-in stop's log lines", async () => {
      const lines = await captureLog();
      const id = await goLive();
      const live = h.q.quorum.registry.get(id);
      if (live) live.voice = true;
      fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "b1" } });
      let stopSent = false;
      fake.on("DELETE", /\/speak$/, () => {
        stopSent = true;
        return { status: 200, body: { status: "stop_sent", bots: 1 } };
      });
      let reads = 0;
      fake.on("GET", /\/speak\/b1$/, () => {
        reads += 1;
        return {
          status: 200,
          body: stopSent ? { status: "failed", reason: "stopped" } : { status: "speaking" },
        };
      });
      const first = h.call("say", { meeting_id: id, text: "Still talking." });
      const second = h.call("say", { meeting_id: id, text: "And more." });
      await until(() => reads > 0);
      expect(await h.call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 2 });
      expect(await first).toEqual({ ok: true, queued: true, cancelled: true });
      expect(await second).toEqual({ ok: true, queued: true, cancelled: true });
      expect(
        lines.find((l) => l.msg === "vexa: speech cancelled (barge-in)")?.fields,
      ).toMatchObject({ meeting_id: id, cancelled: 2 });
    });

    it.each([
      [
        "no bot was listening for the stop",
        { status: 200, body: { status: "stop_sent", bots: 0 } },
      ],
      ["the stop route failed", { status: 503, body: { detail: "bot command bus unavailable" } }],
    ])("names the meeting when %s", async (_why, reply) => {
      const lines = await captureLog();
      const id = await goLive();
      const live = h.q.quorum.registry.get(id);
      if (live) live.voice = true;
      fake.on("POST", /\/speak$/, { status: 200, body: { status: "queued", request_id: "n1" } });
      fake.on("DELETE", /\/speak$/, reply);
      let reads = 0;
      fake.on("GET", /\/speak\/n1$/, () => {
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
      expect(
        lines.find((l) => l.level === "warn" && /speech not stopped/.test(l.msg))?.fields,
      ).toMatchObject({ meeting_id: id });
    });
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
