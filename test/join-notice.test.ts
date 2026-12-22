import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_JOIN_NOTICE, loadConfig } from "../src/config.js";
import type { ChatOutcome, PlatformAdapter } from "../src/adapter.js";
import { success } from "../src/errors.js";
import { silentLogger, type Logger } from "../src/log.js";
import { Meeting, Registry } from "../src/meeting.js";
import { Scheduler } from "../src/schedule.js";
import { Quorum } from "../src/service.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import { startHarness, tempDir, until, writeSecret, type Harness } from "./helpers/harness.js";

/**
 * The join notice (#240): one chat line posted when a meeting first goes live, so a standalone
 * consumer's participants are told a bot is recording — the notice floor any consumer inherits
 * (docs/data-handling.md). `off` suppresses it for a consumer that posts its own consent notice.
 */

const fake = new FakeVexa();
let h: Harness | undefined;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.stop());

beforeEach(async () => {
  fake.reset();
  fake.requests.length = 0;
  fake.rows.length = 0;
  await until(() => fake.sockets.size === 0);
});
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MEET = "https://meet.google.com/abc-defg-hij";

async function start(env: Record<string, string | undefined> = {}, log?: Logger): Promise<Harness> {
  h = await startHarness(
    {
      QUORUM_VEXA_URL: fake.url,
      QUORUM_VEXA_API_KEY_FILE: writeSecret(tempDir(), "vexa", fake.apiKey),
      QUORUM_VEXA_WS_BACKOFF_MIN_MS: "10",
      QUORUM_VEXA_WS_BACKOFF_MAX_MS: "20",
      ...env,
    },
    undefined,
    log,
  );
  return h;
}

/** The chat lines quorum POSTed to the fake gateway, (path, text) pairs. */
function chatPosts(): { path: string; text: string }[] {
  return fake.requests
    .filter((r) => r.method === "POST" && /\/bots\/[^/]+\/[^/]+\/chat$/.test(r.path))
    .map((r) => ({ path: r.path, text: (r.body as { text?: string }).text ?? "" }));
}

/** Joins MEET and drives it live through the gateway feed, as a meeting going live on its own. */
async function joinLive(displayName: string): Promise<string> {
  const join = await h?.call("meeting.join", { url: MEET, display_name: displayName });
  expect(join).toMatchObject({ ok: true, platform: "google_meet" });
  const id = join?.meeting_id as string;
  await until(() => fake.sockets.size > 0 && fake.subscribeFrames.length > 0);
  await until(() => fake.requests.some((r) => r.method === "GET" && r.path.startsWith("/bots?")));
  await new Promise((res) => setTimeout(res, 20));
  fake.broadcast({
    type: "meeting.status",
    meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
    payload: { status: "active" },
  });
  await until(() => h?.q.quorum.registry.get(id)?.state === "live");
  return id;
}

describe("the join notice", () => {
  it("posts the default text once, when the meeting first goes live", async () => {
    await start();
    await joinLive("Standalone bot");
    await until(() => chatPosts().length === 1);
    expect(chatPosts()).toEqual([
      { path: "/bots/google_meet/abc-defg-hij/chat", text: DEFAULT_JOIN_NOTICE },
    ]);

    // A repeat join returns the same meeting and posts no second notice.
    const again = await h?.call("meeting.join", { url: MEET, display_name: "Standalone bot" });
    expect(again).toMatchObject({ ok: true, state: "live" });
    await new Promise((res) => setTimeout(res, 50));
    expect(chatPosts()).toHaveLength(1);
  });

  it("posts a custom text verbatim", async () => {
    await start({ QUORUM_JOIN_NOTICE: "Custom notice: this bot records the meeting." });
    await joinLive("Standalone bot");
    await until(() => chatPosts().length === 1);
    expect(chatPosts()[0]?.text).toBe("Custom notice: this bot records the meeting.");
  });

  it("posts nothing when QUORUM_JOIN_NOTICE=off", async () => {
    await start({ QUORUM_JOIN_NOTICE: "off" });
    const id = await joinLive("Standalone bot");
    // Post-live work the notice would have raced with: a transcript segment arrives and is read.
    fake.broadcast({
      type: "transcript",
      meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
      confirmed: [
        { segment_id: "s:1", speaker: "Alice", text: "hello", start: 1, end: 2, completed: true },
      ],
      pending: [],
    });
    await until(() => (h?.q.quorum.registry.get(id)?.readSegments().segments.length ?? 0) === 1);
    const tr = await h?.call("transcript.read", { meeting_id: id });
    expect(tr).toMatchObject({ ok: true, next_seq: 1 });
    await new Promise((res) => setTimeout(res, 50));
    expect(chatPosts()).toEqual([]);
  });

  it("logs a warning and keeps the meeting live when the notice cannot be posted", async () => {
    const warnings: string[] = [];
    const log: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (msg) => warnings.push(msg),
      error: () => undefined,
    };
    await start({}, log);
    fake.on("POST", /\/chat$/, { status: 500, body: { detail: "chat is broken" } });
    const id = await joinLive("Standalone bot");
    await until(() => warnings.some((w) => w === "join notice could not be posted"));
    const status = await h?.call("meeting.status", { meeting_id: id });
    expect(status).toMatchObject({ ok: true, state: "live" });
  });
});

/** A Quorum over a bare registry and a recording adapter, for the once-per-meeting rules. */
function rig(env: Record<string, string | undefined> = {}): {
  registry: Registry;
  chats: { meeting: Meeting; text: string }[];
} {
  const registry = new Registry(60_000);
  const chats: { meeting: Meeting; text: string }[] = [];
  const adapter: PlatformAdapter = {
    join: async () => undefined,
    leave: async () => undefined,
    refresh: async () => undefined,
    chat: async (meeting, text): Promise<ChatOutcome> => {
      chats.push({ meeting, text });
      return { delivery: "confirmed" };
    },
    say: async () => ({}),
    erase: async () => undefined,
  };
  new Quorum({
    config: loadConfig(env),
    registry,
    adapters: { companion: adapter },
    log: silentLogger,
    scheduler: new Scheduler({
      registry,
      log: silentLogger,
      maxPending: 10,
      fire: async () => success({ meeting_id: "m_x", platform: "companion", state: "live" }),
    }),
  });
  return { registry, chats };
}

describe("the join notice bookkeeping", () => {
  it("posts once per meeting, however often it goes live again", async () => {
    const { registry, chats } = rig();
    const m = new Meeting({ platform: "companion", bufferSize: 10, displayName: "Hive" });
    registry.add(m);
    m.setState("live");
    m.setState("lobby");
    m.setState("live");
    await until(() => chats.length === 1);
    expect(chats).toEqual([{ meeting: m, text: DEFAULT_JOIN_NOTICE }]);
    await new Promise((res) => setTimeout(res, 30));
    expect(chats).toHaveLength(1);
  });

  it("ignores a live event for a meeting it no longer knows", async () => {
    const { registry, chats } = rig();
    registry.emit({ type: "state", meeting_id: "m_gone", state: "live" });
    await new Promise((res) => setTimeout(res, 30));
    expect(chats).toEqual([]);
  });

  it("posts nothing when the notice is off", async () => {
    const { registry, chats } = rig({ QUORUM_JOIN_NOTICE: "off" });
    const m = new Meeting({ platform: "companion", bufferSize: 10, displayName: "Hive" });
    registry.add(m);
    m.setState("live");
    await new Promise((res) => setTimeout(res, 30));
    expect(chats).toEqual([]);
  });
});
