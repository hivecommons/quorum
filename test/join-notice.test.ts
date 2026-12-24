import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_JOIN_NOTICE } from "../src/config.js";
import { silentLogger, type Logger } from "../src/log.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import {
  TOKEN,
  startHarness,
  tempDir,
  until,
  writeSecret,
  type Harness,
} from "./helpers/harness.js";

/**
 * The join notice (#240, Option A): quorum's participant-facing notice floor. On by default, it
 * is posted in the meeting chat the first time a meeting goes live — the moment a standalone
 * consumer's participants can first be told — suppressed with QUORUM_JOIN_NOTICE when a consumer
 * posts its own (hive does), and never part of a tool result: best effort, logged either way.
 */

const fake = new FakeVexa();
let h: Harness;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.stop());

const SYNC_SETTLE_MS = 20;
/** Whether this harness's feed has opened and its first REST read has been answered. */
let feedSynced = false;

interface Line {
  level: string;
  msg: string;
  fields?: Record<string, unknown>;
}

const lines: Line[] = [];
const log: Logger = {
  ...silentLogger,
  info: (msg, fields) => lines.push({ level: "info", msg, fields }),
  warn: (msg, fields) => lines.push({ level: "warn", msg, fields }),
};

function start(env: Record<string, string | undefined> = {}): Promise<Harness> {
  feedSynced = false;
  lines.length = 0;
  return startHarness(
    {
      QUORUM_VEXA_URL: fake.url,
      QUORUM_VEXA_API_KEY_FILE: writeSecret(tempDir(), "vexa", fake.apiKey),
      QUORUM_VEXA_WS_BACKOFF_MIN_MS: "10",
      QUORUM_VEXA_WS_BACKOFF_MAX_MS: "20",
      QUORUM_CHAT_CONFIRM_TIMEOUT_MS: "200",
      QUORUM_CHAT_CONFIRM_POLL_MS: "10",
      ...env,
    },
    undefined,
    log,
  );
}

beforeEach(async () => {
  fake.reset();
  fake.requests.length = 0;
  fake.rows.length = 0;
  await until(() => fake.sockets.size === 0);
  h = await start();
});
afterEach(() => h.close());

/** Restarts the harness with a different environment, on a clean fake. */
async function restart(env: Record<string, string | undefined> = {}): Promise<void> {
  await h.close();
  await until(() => fake.sockets.size === 0);
  fake.reset();
  fake.requests.length = 0;
  fake.rows.length = 0;
  h = await start(env);
}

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

function goActive(): void {
  fake.broadcast({
    type: "meeting.status",
    meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
    payload: { status: "active" },
  });
}

/** The notice sends quorum has posted to the meeting chat, if any. */
function noticePosts(): { text: string }[] {
  return fake.requests
    .filter((r) => r.method === "POST" && r.path === "/bots/google_meet/abc-defg-hij/chat")
    .map((r) => r.body as { text: string });
}

describe("join notice", () => {
  it("posts the default text once, when the meeting first goes live", async () => {
    await restart({ QUORUM_JOIN_NOTICE: undefined }); // unset: the shipped default, on
    const id = await joinMeet();
    expect(noticePosts()).toEqual([]); // requested is not live: nothing is posted yet
    goActive();
    await until(() => h.q.quorum.registry.get(id)?.state === "live");
    await until(() => noticePosts().length === 1);
    expect(noticePosts()).toEqual([{ text: DEFAULT_JOIN_NOTICE }]);
    // Logged only once delivery is confirmed, which is after the fake has seen the POST.
    await until(() => lines.some((l) => l.msg === "join notice posted"));
    expect(lines.find((l) => l.msg === "join notice posted")?.fields).toMatchObject({
      meeting_id: id,
      platform: "google_meet",
    });

    // A repeat join of the meeting quorum is already in is idempotent: no second notice.
    const again = await h.call("meeting.join", { url: MEET, display_name: "Hive notes" });
    expect(again.meeting_id).toBe(id);
    await new Promise((res) => setTimeout(res, 100));
    expect(noticePosts()).toHaveLength(1);
  });

  it("posts a custom QUORUM_JOIN_NOTICE text", async () => {
    await restart({ QUORUM_JOIN_NOTICE: "This call is transcribed by Acme's agent." });
    const id = await joinMeet();
    goActive();
    await until(() => h.q.quorum.registry.get(id)?.state === "live");
    await until(() => noticePosts().length === 1);
    expect(noticePosts()).toEqual([{ text: "This call is transcribed by Acme's agent." }]);
    // Let the send finish inside this test, or its log line lands in the next one's.
    await until(() => lines.some((l) => l.msg === "join notice posted"));
  });

  it("posts nothing when QUORUM_JOIN_NOTICE is suppressed", async () => {
    const id = await joinMeet(); // this harness runs with QUORUM_JOIN_NOTICE=off
    goActive();
    await until(() => h.q.quorum.registry.get(id)?.state === "live");
    await new Promise((res) => setTimeout(res, 100));
    expect(noticePosts()).toEqual([]);
    expect(lines.some((l) => l.msg.startsWith("join notice"))).toBe(false);
  });

  it("never fails the meeting when the chat refuses the notice, and says so in the log", async () => {
    await restart({ QUORUM_JOIN_NOTICE: undefined }); // the notice on: the harness default is off
    fake.on("POST", /\/chat$/, { status: 409, body: { detail: "bot not admitted" } });
    const id = await joinMeet();
    goActive();
    await until(() => h.q.quorum.registry.get(id)?.state === "live");
    await until(() => lines.some((l) => l.msg === "join notice not posted"));
    const warn = lines.find((l) => l.msg === "join notice not posted");
    expect(warn?.fields).toMatchObject({ meeting_id: id, platform: "google_meet" });
    // The notice is not part of the join: the meeting stays live without it.
    expect(h.q.quorum.registry.get(id)?.state).toBe("live");
  });

  it("warns when the platform never confirms the notice, and does not repost", async () => {
    await restart({ QUORUM_JOIN_NOTICE: undefined }); // the notice on: the harness default is off
    fake.on("GET", /\/chat\/req1$/, { status: 200, body: { status: "queued" } });
    const id = await joinMeet();
    goActive();
    await until(() => h.q.quorum.registry.get(id)?.state === "live");
    await until(() => lines.some((l) => l.msg === "join notice not confirmed by the platform"));
    await new Promise((res) => setTimeout(res, 100));
    expect(noticePosts()).toHaveLength(1);
  });

  it("never posts on the companion platform: its own consent prompt is the gate", async () => {
    await restart({
      QUORUM_JOIN_NOTICE: "notice text",
      QUORUM_COMPANION_TEXT_SEGMENTS: "1",
    });
    const r = await h.call("meeting.join", {
      platform: "companion",
      display_name: "Companion",
    });
    expect(r).toMatchObject({ ok: true, platform: "companion", state: "live" });
    // The companion's chat is the outbox its window reads: the notice must not land there.
    const outboxUrl = `${h.q.url}/companion/outbox?meeting_id=${r.meeting_id}&after=0`;
    const outbox = await fetch(outboxUrl, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(outbox.status).toBe(200);
    expect(await outbox.json()).toMatchObject({ lines: [] });
    expect(lines.some((l) => l.msg.startsWith("join notice"))).toBe(false);
  });
});
