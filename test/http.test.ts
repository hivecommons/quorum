import { request } from "node:http";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlatformAdapter } from "../src/adapter.js";
import { bearerMatches } from "../src/http.js";
import { createLogger } from "../src/log.js";
import { Meeting } from "../src/meeting.js";
import { TOKEN, openSse, startHarness, type Harness } from "./helpers/harness.js";

/** An adapter for /readyz tests: readiness reads only `connected`, so the rest never runs. */
function discordStub(connected: () => boolean): PlatformAdapter & { connected: () => boolean } {
  const unused = async () => undefined;
  return {
    join: async () => undefined,
    leave: unused,
    refresh: unused,
    chat: async () => ({ delivery: "unconfirmed" as const }),
    say: async () => ({}),
    erase: unused,
    connected,
  };
}

let h: Harness;
beforeEach(async () => {
  h = await startHarness({ QUORUM_SSE_HEARTBEAT_S: "1", QUORUM_MAX_BODY_BYTES: "2048" });
});
afterEach(() => h.close());

function rawRequest(
  method: string,
  path: string,
  body?: string,
  auth = true,
  hh: Harness = h,
): Promise<{ status: number; text: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(hh.q.url + path);
    const req = request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}),
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c: Buffer) => (text += c.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("bearerMatches", () => {
  it("compares in constant time and needs a non-empty token", () => {
    expect(bearerMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(bearerMatches(`bearer   ${TOKEN}`, TOKEN)).toBe(true);
    expect(bearerMatches("Bearer wrong", TOKEN)).toBe(false);
    expect(bearerMatches(undefined, TOKEN)).toBe(false);
    expect(bearerMatches("Basic abc", TOKEN)).toBe(false);
    expect(bearerMatches("Bearer ", "")).toBe(false);
  });
});

describe("HTTP surface", () => {
  it("serves /healthz without auth", async () => {
    const r = await rawRequest("GET", "/healthz", undefined, false);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toMatchObject({
      ok: true,
      contract: "quorum.contract/v1",
      capabilities: { barge_in: false, text_segments: false },
    });
  });

  it("serves /healthz capabilities that mirror the env vars", async () => {
    const env = { QUORUM_BARGE_IN: "true", QUORUM_COMPANION_TEXT_SEGMENTS: "1" };
    const h2 = await startHarness(env);
    try {
      const r = await rawRequest("GET", "/healthz", undefined, false, h2);
      expect(r.status).toBe(200);
      expect(JSON.parse(r.text)).toMatchObject({
        capabilities: { barge_in: true, text_segments: true },
      });
    } finally {
      await h2.close();
    }
  });

  it("serves /readyz without auth, 503 naming the disconnected adapters", async () => {
    // A discord adapter whose gateway login never finished; only its connected probe
    // is read here, so the rest of the stub never runs.
    const h2 = await startHarness({}, async () => ({ discord: discordStub(() => false) }));
    try {
      const r = await rawRequest("GET", "/readyz", undefined, false, h2);
      expect(r.status).toBe(503);
      expect(JSON.parse(r.text)).toEqual({ ready: false, disconnected: ["discord"] });
    } finally {
      await h2.close();
    }
  });

  it("answers /readyz 200 with no companion configured: not configured is not down", async () => {
    // No QUORUM_TRANSCRIBE_URL and no QUORUM_COMPANION_TEXT_SEGMENTS, so the companion
    // registers no probe: an unconfigured adapter is a configuration question, and
    // readiness must not name it (the gauge reads the same way: no series).
    const r = await rawRequest("GET", "/readyz", undefined, false);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ ready: true, disconnected: [] });
  });

  it("answers /readyz 200 once every registered adapter reports connected", async () => {
    // Text-segment mode: the companion transcribes locally, so it needs no transcription
    // service; vexa and discord are not registered at all.
    const h2 = await startHarness({ QUORUM_COMPANION_TEXT_SEGMENTS: "1" });
    try {
      const r = await fetch(h2.q.url + "/readyz");
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ready: true, disconnected: [] });
      // /healthz stays pure liveness either way.
      const liveness = await fetch(h2.q.url + "/healthz");
      expect(liveness.status).toBe(200);
      expect(await liveness.json()).toMatchObject({ ok: true });
    } finally {
      await h2.close();
    }
  });

  it("refuses requests without the bearer token", async () => {
    for (const path of ["/mcp", "/events", "/other"]) {
      const r = await rawRequest("GET", path, undefined, false);
      expect(r.status).toBe(401);
      expect(r.headers["www-authenticate"]).toBe("Bearer");
    }
    const bad = await openSse(`${h.q.url}/events`, "nope");
    expect(bad.status).toBe(401);
  });

  it("logs one warn a minute at most for refused bearers, and never the token", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const h2 = await startHarness({}, undefined, log);
    try {
      for (const path of ["/mcp", "/events", "/other"]) {
        expect((await rawRequest("GET", path, undefined, false, h2)).status).toBe(401);
      }
      // Three refusals inside one minute: one warn line, on the first of them.
      const warns = lines.filter((l) => l.msg === "unauthorized request");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ level: "warn", method: "GET", path: "/mcp" });
      expect(JSON.stringify(warns[0])).not.toContain(TOKEN);
    } finally {
      await h2.close();
    }
  });

  it("answers 404, 405, 413 and parse errors", async () => {
    expect((await rawRequest("GET", "/nope")).status).toBe(404);
    expect((await rawRequest("GET", "/mcp")).status).toBe(405);
    expect((await rawRequest("DELETE", "/mcp")).status).toBe(405);
    expect((await rawRequest("POST", "/mcp", "x".repeat(5000))).status).toBe(413);
    expect((await rawRequest("POST", "/mcp", "{not json")).status).toBe(400);
    expect((await rawRequest("POST", "/events")).status).toBe(405);
    expect((await rawRequest("GET", "/events?meeting_id=m_missing")).status).toBe(404);
    expect((await rawRequest("GET", "/events?after_seq=-2")).status).toBe(400);
    for (const bad of ["", "1e2", "0x10", "4.0"]) {
      expect((await rawRequest("GET", `/events?after_seq=${bad}`)).status).toBe(400);
    }
  });

  it("answers a JSON-RPC error when the MCP request is not valid JSON-RPC", async () => {
    const r = await rawRequest("POST", "/mcp", JSON.stringify({ hello: 1 }));
    expect(r.status).toBeGreaterThanOrEqual(400);
  });

  it("logs one warn a minute at most for refused /mcp requests, and never the body", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const h2 = await startHarness({}, undefined, log);
    try {
      // Two refusals inside one minute: one warn line, on the first of them.
      expect((await rawRequest("GET", "/mcp", undefined, true, h2)).status).toBe(405);
      expect((await rawRequest("POST", "/mcp", "{not json", true, h2)).status).toBe(400);
      const warns = lines.filter((l) => l.msg === "mcp request rejected");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ level: "warn", method: "GET", status: 405 });
      expect(JSON.stringify(warns[0])).not.toContain("not json");
    } finally {
      await h2.close();
    }
  });

  it("sends heartbeats and pending Discord requests on the global stream", async () => {
    const m = new Meeting({ platform: "discord", bufferSize: 5 });
    m.guildId = "111111";
    m.channelId = "222222";
    h.q.quorum.registry.add(m);
    const other = new Meeting({ platform: "zoom", bufferSize: 5, state: "live" });
    h.q.quorum.registry.add(other);
    const done = new Meeting({ platform: "zoom", bufferSize: 5, state: "ended" });
    h.q.quorum.registry.add(done);
    const sse = await openSse(`${h.q.url}/events`);
    await sse.waitFor((e) => e.length === 2);
    expect(sse.events[0]).toEqual({
      type: "state",
      meeting_id: m.id,
      state: "requested",
      platform: "discord",
      guild_id: "111111",
      channel_id: "222222",
    });
    expect(sse.events[1]).toEqual({ type: "state", meeting_id: other.id, state: "live" });
    await new Promise((r) => setTimeout(r, 1200));
    expect(sse.raw.some((b) => b === ": ping")).toBe(true);
    m.setState("failed", "declined");
    await sse.waitFor((e) => e.some((x) => x.reason === "declined"));
    sse.close();
  });

  it("starts a meeting stream with its current state including the reason", async () => {
    const m = new Meeting({ platform: "zoom", bufferSize: 5 });
    h.q.quorum.registry.add(m);
    m.setState("lobby", "needs_help");
    const sse = await openSse(`${h.q.url}/events?meeting_id=${m.id}`);
    await sse.waitFor((e) => e.length === 1);
    expect(sse.events[0]).toEqual({
      type: "state",
      meeting_id: m.id,
      state: "lobby",
      reason: "needs_help",
    });
    sse.close();
  });

  it("counts SSE clients and events sent, logging connect and consumer-side close", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const h2 = await startHarness({}, undefined, log);
    try {
      const scrape = (): Promise<Response> =>
        fetch(h2.q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } });
      const scrapeUntil = async (pred: (text: string) => boolean): Promise<void> => {
        for (let i = 0; i < 150; i++) {
          if (pred(await (await scrape()).text())) {
            return;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`scrape never matched: ${await (await scrape()).text()}`);
      };
      const m = new Meeting({ platform: "zoom", bufferSize: 5, state: "live" });
      h2.q.quorum.registry.add(m);
      const all = await openSse(`${h2.q.url}/events`);
      await all.waitFor((e) => e.length === 1);
      const one = await openSse(`${h2.q.url}/events?meeting_id=${m.id}`);
      await one.waitFor((e) => e.length === 1);
      // Both streams are attached, each wrote its one snapshot event.
      const text = await (await scrape()).text();
      expect(text).toContain('quorum_sse_clients{scope="all"} 1');
      expect(text).toContain('quorum_sse_clients{scope="meeting"} 1');
      expect(text).toContain("quorum_sse_events_sent_total 2");
      // A consumer that goes away drops its own scope's gauge and logs the close quorum
      // did not initiate itself.
      all.close();
      await scrapeUntil((t) => t.includes('quorum_sse_clients{scope="all"} 0'));
      // A stream quorum ends itself, because the meeting was removed, brings the gauge down
      // without a disconnect line: that close is the normal end of the stream.
      h2.q.quorum.registry.remove(m.id);
      await scrapeUntil((t) => t.includes('quorum_sse_clients{scope="meeting"} 0'));
      const connects = lines.filter((l) => l.msg === "sse client connected");
      expect(connects).toHaveLength(2);
      expect(connects[0]).toMatchObject({ level: "info", scope: "all" });
      expect(connects[1]).toMatchObject({ level: "info", scope: "meeting" });
      const disconnects = lines.filter((l) => l.msg === "sse client disconnected");
      expect(disconnects).toHaveLength(1);
      expect(disconnects[0]).toMatchObject({ level: "info", scope: "all" });
      one.close();
      // A stream still open at shutdown is destroyed by quorum's own close: no disconnect line.
      const late = await openSse(`${h2.q.url}/events`);
      for (
        let i = 0;
        i < 150 && lines.filter((l) => l.msg === "sse client connected").length < 3;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(lines.filter((l) => l.msg === "sse client connected")).toHaveLength(3);
      await h2.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(lines.filter((l) => l.msg === "sse client disconnected")).toHaveLength(1);
      late.close();
    } finally {
      await h2.close().catch(() => undefined);
    }
  });

  it("drops a /events consumer that stops reading instead of buffering without bound", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const h2 = await startHarness({}, undefined, log);
    try {
      const m = new Meeting({ platform: "zoom", bufferSize: 5, state: "live" });
      h2.q.quorum.registry.add(m);
      const sock = connect(Number(new URL(h2.q.url).port), "127.0.0.1");
      sock.pause();
      sock.write(
        `GET /events?meeting_id=${m.id} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`,
      );
      const scrape = async (): Promise<string> =>
        (
          await fetch(h2.q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
        ).text();
      for (
        let i = 0;
        i < 150 && !(await scrape()).includes('quorum_sse_clients{scope="meeting"} 1');
        i++
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const big = "x".repeat(256 * 1024);
      for (let i = 0; i < 100; i++) {
        m.addSegment({
          key: `k${i}`,
          speaker: { id: "s", name: "S" },
          text: big,
          start: i,
          end: i + 1,
          final: true,
        });
      }
      const text = await scrape();
      expect(text).toContain("quorum_sse_stalled_disconnects_total 1");
      expect(text).toContain('quorum_sse_clients{scope="meeting"} 0');
      expect(lines.some((l) => l.msg === "sse client stalled" && l.level === "warn")).toBe(true);
      expect(lines.some((l) => l.msg === "sse client dropped" && l.level === "info")).toBe(true);
      expect(lines.some((l) => l.msg === "sse client disconnected")).toBe(false);
      sock.destroy();
    } finally {
      await h2.close().catch(() => undefined);
    }
  });

  it("answers platform_unavailable for Vexa platforms when QUORUM_VEXA_URL is unset", async () => {
    expect(
      await h.call("meeting.join", {
        url: "https://meet.google.com/abc-defg-hij",
        display_name: "H",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "platform_unavailable" },
    });
  });
});
