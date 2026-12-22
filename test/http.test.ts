import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bearerMatches } from "../src/http.js";
import { createLogger } from "../src/log.js";
import { Meeting } from "../src/meeting.js";
import { TOKEN, openSse, startHarness, until, type Harness } from "./helpers/harness.js";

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
): Promise<{ status: number; text: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(h.q.url + path);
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
    expect(JSON.parse(r.text)).toMatchObject({ ok: true, contract: "quorum.contract/v1" });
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

describe("GET /events observability", () => {
  const scrape = (): Promise<string> =>
    rawRequest("GET", "/metrics").then((r) => {
      expect(r.status).toBe(200);
      return r.text;
    });

  /** Polls /metrics until `pred` holds, so a close that is still propagating is waited out. */
  async function scrapeUntil(pred: (text: string) => boolean): Promise<string> {
    const start = Date.now();
    for (;;) {
      const text = await scrape();
      if (pred(text)) {
        return text;
      }
      if (Date.now() - start > 3000) {
        throw new Error("timed out waiting for metrics: " + text);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("gauges attached clients by scope and counts every event written", async () => {
    const m = new Meeting({ platform: "zoom", bufferSize: 5 });
    h.q.quorum.registry.add(m);
    const all = await openSse(`${h.q.url}/events`);
    const one = await openSse(`${h.q.url}/events?meeting_id=${m.id}`);
    await all.waitFor((e) => e.length === 1);
    await one.waitFor((e) => e.length === 1);
    let text = await scrape();
    expect(text).toContain('quorum_sse_clients{scope="all"} 1');
    expect(text).toContain('quorum_sse_clients{scope="meeting"} 1');
    expect(text).toContain("quorum_sse_events_sent_total 2");
    m.setState("lobby", "needs_help");
    await all.waitFor((e) => e.some((x) => x.reason === "needs_help"));
    await one.waitFor((e) => e.some((x) => x.reason === "needs_help"));
    text = await scrape();
    expect(text).toContain("quorum_sse_events_sent_total 4");
    all.close();
    one.close();
    text = await scrapeUntil((t) => t.includes('quorum_sse_clients{scope="all"} 0'));
    expect(text).toContain('quorum_sse_clients{scope="meeting"} 0');
  });

  it("logs a client attaching and going away, and stays quiet when quorum ends the stream", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("info", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const h2 = await startHarness({}, undefined, log);
    try {
      const m = new Meeting({ platform: "zoom", bufferSize: 5 });
      h2.q.quorum.registry.add(m);
      const gone = await openSse(`${h2.q.url}/events?meeting_id=${m.id}`);
      await gone.waitFor((e) => e.length === 1);
      expect(lines).toContainEqual({
        ts: expect.any(String),
        level: "info",
        msg: "sse client connected",
        scope: "meeting",
      });
      gone.close();
      await until(() => lines.some((l) => l.msg === "sse client disconnected"));
      expect(lines.at(-1)).toMatchObject({
        level: "info",
        msg: "sse client disconnected",
        scope: "meeting",
      });

      // A stream quorum ends itself (the followed meeting is removed) logs nothing and still
      // drops the gauge.
      const ended = await openSse(`${h2.q.url}/events?meeting_id=${m.id}`);
      await ended.waitFor((e) => e.length === 1);
      h2.q.quorum.registry.remove(m.id);
      const text = await (async () => {
        const start = Date.now();
        for (;;) {
          const res = await fetch(h2.q.url + "/metrics", {
            headers: { Authorization: `Bearer ${TOKEN}` },
          });
          const t = await res.text();
          if (t.includes('quorum_sse_clients{scope="meeting"} 0') || Date.now() - start > 3000) {
            return t;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
      })();
      expect(text).toContain('quorum_sse_clients{scope="meeting"} 0');
      expect(lines.filter((l) => l.msg === "sse client connected")).toHaveLength(2);
      expect(lines.filter((l) => l.msg === "sse client disconnected")).toHaveLength(1);
    } finally {
      await h2.close();
    }
  });
});
