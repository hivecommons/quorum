import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CAPABILITIES } from "../src/capabilities.js";
import { DEFAULT_JOIN_NOTICE } from "../src/config.js";
import { silentLogger } from "../src/log.js";
import { TOOLS } from "../src/mcp.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import {
  TOKEN,
  openSse,
  resyncAppliedLogger,
  startHarness,
  tempDir,
  until,
  writeSecret,
  type Harness,
} from "./helpers/harness.js";

/**
 * The standalone consumer (#209): quorum documented as runnable without hive, driven exactly as
 * docs/contract.md fixes the surface — a generic stock-SDK MCP client over streamable HTTP with
 * the bearer token, plus the SSE stream with after_seq reconnect. Only /healthz, /mcp and
 * /events are touched, and no hive-side helper is used to talk to the server: the client is the
 * same one any second consumer would build.
 */

const fake = new FakeVexa();
let h: Harness;
const resyncLog = resyncAppliedLogger();

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.stop());

beforeEach(async () => {
  fake.reset();
  fake.requests.length = 0;
  fake.rows.length = 0;
  await until(() => fake.sockets.size === 0);
  resyncLog.reset();
  h = await startHarness(
    {
      QUORUM_VEXA_URL: fake.url,
      QUORUM_VEXA_API_KEY_FILE: writeSecret(tempDir(), "vexa", fake.apiKey),
      QUORUM_VEXA_WS_BACKOFF_MIN_MS: "10",
      QUORUM_VEXA_WS_BACKOFF_MAX_MS: "20",
      // The standalone path ships as documented: the join notice is on (its default), exactly
      // what a consumer without hive inherits (#240).
      QUORUM_JOIN_NOTICE: undefined,
    },
    undefined,
    resyncLog.wrap(silentLogger),
  );
});
afterEach(() => h.close());

const MEET = "https://meet.google.com/abc-defg-hij";
/** The tools docs/contract.md section 1 lists, as served to any client by tools/list. */
const TOOL_NAMES = TOOLS.map((t) => t.name).sort();

async function startClient(): Promise<Client> {
  const client = new Client({ name: "standalone-consumer", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${h.q.url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
  });
  await client.connect(transport);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  return res.structuredContent as Record<string, unknown>;
}

describe("a second consumer without hive", () => {
  it("healthz, then drives /mcp and /events with a stock MCP client and its own bearer", async () => {
    // 1. Health needs no auth and names the contract the consumer builds against, with the
    // capability keys it feature-detects on instead of tracking quorum versions.
    const health = await fetch(`${h.q.url}/healthz`);
    expect(health.status).toBe(200);
    const reported = (await health.json()) as Record<string, unknown>;
    expect(reported).toMatchObject({ ok: true, contract: "quorum.contract/v1" });
    const capabilities = reported.capabilities as Record<string, boolean>;
    expect(Object.keys(capabilities).sort()).toEqual([...CAPABILITIES].sort());
    expect(capabilities.barge_in).toBe(false);

    // 2. The bearer is the only auth: without it the MCP endpoint refuses the client.
    const anon = await fetch(`${h.q.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(anon.status).toBe(401);

    // 3. A stock SDK client initializes and sees exactly the contract tool list.
    const client = await startClient();
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);

      // 4. It joins a meeting on its own Vexa credentials (here the fake gateway).
      const join = await call(client, "meeting.join", {
        url: MEET,
        display_name: "Second consumer",
      });
      expect(join).toMatchObject({ ok: true, platform: "google_meet", state: "requested" });
      const id = join.meeting_id as string;
      await until(() => fake.sockets.size > 0 && fake.subscribeFrames.length > 0);
      // The adapter reads the bot's row once over REST when the feed opens, and applies it.
      // Wait for that apply before sending frames, or it could undo them.
      await until(resyncLog.applied);
      fake.broadcast({
        type: "meeting.status",
        meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
        payload: { status: "active" },
      });
      await until(() => h.q.quorum.registry.get(id)?.state === "live");

      // 4b. With no hive to post a consent notice, the participant-facing floor is quorum's own:
      //     the join notice is posted in the meeting chat without the consumer asking for it.
      await until(() => fake.requests.some((r) => r.method === "POST" && /\/chat$/.test(r.path)));
      const notices = fake.requests
        .filter((r) => r.method === "POST" && /\/chat$/.test(r.path))
        .map((r) => r.body as { text?: string });
      expect(notices).toEqual([{ text: DEFAULT_JOIN_NOTICE }]);

      // 5. It follows the meeting on /events, same bearer.
      const sse = await openSse(`${h.q.url}/events?meeting_id=${id}`);
      await sse.waitFor((e) => e.length === 1);
      expect(sse.events[0]).toEqual({ type: "state", meeting_id: id, state: "live" });

      const segment = (text: string, sid: string) => ({
        type: "transcript",
        meeting: { id: 100 },
        confirmed: [{ segment_id: sid, speaker: "Alice", text, start: 1, end: 2, completed: true }],
        pending: [],
      });
      fake.broadcast(segment("hello from the meeting", "s:1"));
      await sse.waitFor((e) => e.filter((x) => x.type === "segment").length === 1);
      expect(sse.events.at(-1)).toMatchObject({
        type: "segment",
        meeting_id: id,
        seq: 1,
        text: "hello from the meeting",
        final: true,
      });

      // 6. It drops the stream, misses an event, and reconnects with after_seq to replay it.
      sse.close();
      fake.broadcast(segment("said while offline", "s:2"));
      const replay = await openSse(`${h.q.url}/events?meeting_id=${id}&after_seq=1`);
      await replay.waitFor((e) => e.filter((x) => x.type === "segment").length === 1);
      expect(replay.events.filter((e) => e.type === "segment")).toEqual([
        {
          type: "segment",
          meeting_id: id,
          seq: 2,
          speaker: { id: "Alice", name: "Alice" },
          text: "said while offline",
          start: 1,
          end: 2,
          final: true,
        },
      ]);
      replay.close();

      // 7. It reads the transcript through the same cursor the stream carries.
      const tr = await call(client, "transcript.read", { meeting_id: id });
      expect(tr).toMatchObject({ ok: true, next_seq: 2 });
      expect((tr.segments as { text: string }[]).map((s) => s.text)).toEqual([
        "hello from the meeting",
        "said while offline",
      ]);
      expect(await call(client, "transcript.read", { meeting_id: id, after_seq: 1 })).toMatchObject(
        {
          ok: true,
          next_seq: 2,
          segments: [{ text: "said while offline" }],
        },
      );

      // 7b. A chat line typed while it had no stream open is not lost either: chat.read pulls
      // it with the same cursor discipline (chat and segments share the seq counter).
      fake.broadcast({
        type: "chat_message",
        meeting: { id: 100 },
        sender: "Alice",
        text: "typed while offline",
        timestamp: 1783728000000,
      });
      await until(() => h.q.quorum.registry.get(id)?.lastSeq === 3);
      const cr = await call(client, "chat.read", { meeting_id: id });
      expect(cr).toMatchObject({ ok: true, next_seq: 3 });
      expect(cr.lines).toEqual([
        {
          meeting_id: id,
          seq: 3,
          author: { id: "Alice", name: "Alice" },
          text: "typed while offline",
          at: new Date(1783728000000).toISOString(),
        },
      ]);
      expect(await call(client, "chat.read", { meeting_id: id, after_seq: 3 })).toMatchObject({
        ok: true,
        lines: [],
        next_seq: 3,
      });

      // 7c. And it can enumerate the meetings without a stream: meeting.list.
      const ml = await call(client, "meeting.list", {});
      expect(ml).toMatchObject({ ok: true });
      expect(ml.meetings).toEqual([{ meeting_id: id, platform: "google_meet", state: "live" }]);

      // 8. And leaves, like any consumer that is done with the meeting.
      expect(await call(client, "meeting.leave", { meeting_id: id })).toMatchObject({
        ok: true,
        state: "ended",
      });
      expect(await call(client, "meeting.list", {})).toMatchObject({
        ok: true,
        meetings: [],
      });
    } finally {
      await client.close();
    }
  });
});
