import { EventEmitter } from "node:events";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlatformAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { bearerMatches, createHttpServer } from "../src/http.js";
import { createLogger, type Logger } from "../src/log.js";
import { Meeting, Registry, type MeetingState, type QuorumEvent } from "../src/meeting.js";
import { Metrics } from "../src/metrics.js";
import type { Quorum } from "../src/service.js";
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
  h = await startHarness({ QUORUM_SSE_HEARTBEAT_S: "0.1", QUORUM_MAX_BODY_BYTES: "2048" });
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

/**
 * TLS handshake bytes straight at the cleartext listener — a proxy forwarding TLS instead of
 * terminating it — whose request never parses, so no route, no 401 and no /mcp counter can
 * see it. Resolves with whatever the listener answered before closing the socket.
 */
function sendTlsGarbage(hh: Harness = h): Promise<string> {
  return new Promise((resolve, reject) => {
    const u = new URL(hh.q.url);
    const socket = connect({ host: u.hostname, port: Number(u.port) }, () => {
      socket.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x5a, 0x01, 0x00, 0x00, 0x46]));
    });
    socket.on("data", (d: Buffer) => {
      resolve(d.toString());
      socket.destroy();
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(""));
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

  it("counts and warns for refused /events subscriptions, never the meeting_id", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const h2 = await startHarness({}, undefined, log);
    try {
      // Three refusals inside one minute: one warn line, on the first of them.
      const post = await rawRequest("POST", "/events", undefined, true, h2);
      const badSeq = await rawRequest("GET", "/events?after_seq=abc", undefined, true, h2);
      const missing = await rawRequest("GET", "/events?meeting_id=m_missing", undefined, true, h2);
      expect(post.status).toBe(405);
      expect(badSeq.status).toBe(400);
      expect(missing.status).toBe(404);
      const warns = lines.filter((l) => l.msg === "sse subscription rejected");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ level: "warn", method: "POST", status: 405 });
      expect(JSON.stringify(warns[0])).not.toContain("m_missing");
      // Every refusal moved its status's counter while the gauge stayed at 0: a consumer whose
      // subscribes are all rejected is now distinguishable from one that never connected.
      const text = await (
        await fetch(h2.q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).text();
      expect(text).toContain('quorum_http_events_rejected_total{status="405"} 1');
      expect(text).toContain('quorum_http_events_rejected_total{status="400"} 1');
      expect(text).toContain('quorum_http_events_rejected_total{status="404"} 1');
      expect(text).toContain('quorum_sse_clients{scope="all"} 0');
    } finally {
      await h2.close();
    }
  });

  it("refuses pre-parse garbage with a raw 400, one warn line a minute and a counter", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const h2 = await startHarness({}, undefined, log);
    try {
      // Two refusals inside one minute: each socket still gets the raw 400 Node's default sent.
      expect(await sendTlsGarbage(h2)).toContain("HTTP/1.1 400 Bad Request");
      expect(await sendTlsGarbage(h2)).toContain("HTTP/1.1 400 Bad Request");
      const warns = lines.filter((l) => l.msg === "http client error");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ level: "warn", code: expect.any(String) });
      expect(typeof warns[0]?.remote).toBe("string");
      // Never any request bytes: the garbage itself must not reach a log line.
      expect(JSON.stringify(lines)).not.toContain("160301005a");
      const scrape = await fetch(h2.q.url + "/metrics", {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(await scrape.text()).toContain("quorum_http_client_errors_total 2");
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
    await new Promise((r) => setTimeout(r, 300));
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
/**
 * Backpressure on /events (#449): a consumer that stops reading while its socket stays open
 * must be dropped after a deadline instead of buffered without bound, and a consumer that
 * drains in time must be kept. Driven through createHttpServer with a fake response whose
 * write() return value the test controls, so the stall is produced directly rather than by
 * filling real kernel socket buffers.
 */
class FakeRes extends EventEmitter {
  readonly chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  private full = false;

  /** Makes write() report that the socket cannot take more data (false, needs a drain). */
  setFull(full: boolean): void {
    this.full = full;
  }

  get writableNeedDrain(): boolean {
    return this.full && !this.writableEnded; // Node reads false once end() is called
  }

  writeHead(): void {
    // headers are irrelevant here; only the write path is under test
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.full;
  }

  end(): void {
    this.writableEnded = true;
    if (!this.full) {
      this.emit("close"); // a full socket cannot flush, so close never follows
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

interface StallRig {
  res: FakeRes;
  metrics: Metrics;
  lines: Record<string, unknown>[];
  registry: Registry;
  emit(event: QuorumEvent): void;
  close(): Promise<void>;
}

/** A listening server with one /events stream whose consumer's reading the test controls. */
function startStallRig(env: Record<string, string>, meeting?: Meeting): StallRig {
  const lines: Record<string, unknown>[] = [];
  const log: Logger = createLogger("debug", (l) => lines.push(JSON.parse(l)));
  const metrics = new Metrics();
  const registry = new Registry(60_000);
  if (meeting) {
    registry.add(meeting);
  }
  const config = loadConfig({
    QUORUM_LISTEN: "127.0.0.1:0",
    QUORUM_JOIN_NOTICE: "off",
    ...env,
  });
  const server = createHttpServer({
    quorum: { registry } as unknown as Quorum,
    config,
    log,
    token: TOKEN,
    metrics,
  });
  server.listen(0, "127.0.0.1");
  const res = new FakeRes();
  const req = {
    method: "GET",
    url: meeting ? `/events?meeting_id=${meeting.id}` : "/events",
    headers: { authorization: `Bearer ${TOKEN}` },
  } as unknown as IncomingMessage;
  server.emit("request", req, res as unknown as ServerResponse);
  return {
    res,
    metrics,
    lines,
    registry,
    emit: (event) => registry.emit(event),
    close: () =>
      new Promise((resolve) => {
        // Always run the close cleanup, so the heartbeat interval and any pending stall
        // timer never outlive the test.
        if (!res.destroyed) {
          if (res.writableEnded) {
            res.emit("close");
          } else {
            res.destroy();
          }
        }
        server.close(() => resolve());
      }),
  };
}

const stateEvent = (state: MeetingState): QuorumEvent => ({
  type: "state",
  meeting_id: "m1",
  state,
});

describe("SSE backpressure", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("warns once, then drops a stream whose consumer never drains, and counts it", async () => {
    const rig = startStallRig({
      QUORUM_SSE_STALL_DEADLINE_MS: "50",
      QUORUM_SSE_HEARTBEAT_S: "3600",
    });
    try {
      rig.emit(stateEvent("live"));
      expect(rig.res.chunks).toHaveLength(2); // the retry line, then the event
      // The consumer stops reading: the socket refuses the next write.
      rig.res.setFull(true);
      rig.emit(stateEvent("lobby"));
      rig.emit(stateEvent("ended"));
      await sleep(150);
      const warns = rig.lines.filter((l) => l.msg === "sse client stalled");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ level: "warn", scope: "all", deadline_ms: 50 });
      const drops = rig.lines.filter((l) => l.msg === "sse client dropped after stall");
      expect(drops).toHaveLength(1);
      expect(drops[0]).toMatchObject({ level: "info", scope: "all" });
      expect(rig.res.destroyed).toBe(true);
      // Quorum initiated this close, so it has its own line, not the consumer-gone one.
      expect(rig.lines.filter((l) => l.msg === "sse client disconnected")).toHaveLength(0);
      const text = rig.metrics.render();
      expect(text).toContain("quorum_sse_stalled_disconnects_total 1");
      expect(text).toContain('quorum_sse_clients{scope="all"} 0');
      // Events after the drop are not written to the destroyed stream.
      const written = rig.res.chunks.length;
      rig.emit(stateEvent("failed"));
      expect(rig.res.chunks).toHaveLength(written);
    } finally {
      await rig.close();
    }
  });

  it("keeps a stream that drains before the deadline, and still logs a consumer-side close", async () => {
    const rig = startStallRig({
      QUORUM_SSE_STALL_DEADLINE_MS: "100",
      QUORUM_SSE_HEARTBEAT_S: "3600",
    });
    try {
      rig.res.setFull(true);
      rig.emit(stateEvent("live"));
      expect(rig.lines.filter((l) => l.msg === "sse client stalled")).toHaveLength(1);
      // The consumer reads again before the deadline fires.
      rig.res.setFull(false);
      rig.res.emit("drain");
      await sleep(200);
      expect(rig.res.destroyed).toBe(false);
      expect(rig.lines.filter((l) => l.msg === "sse client dropped after stall")).toHaveLength(0);
      expect(rig.metrics.render()).not.toContain("quorum_sse_stalled_disconnects_total 1");
      // A close the consumer initiates is still logged, and brings the gauge down.
      rig.res.destroy();
      expect(rig.lines.filter((l) => l.msg === "sse client disconnected")).toHaveLength(1);
      expect(rig.metrics.render()).toContain('quorum_sse_clients{scope="all"} 0');
    } finally {
      await rig.close();
    }
  });

  it("turns the drop off with QUORUM_SSE_STALL_DEADLINE_MS=0", async () => {
    const rig = startStallRig({
      QUORUM_SSE_STALL_DEADLINE_MS: "0",
      QUORUM_SSE_HEARTBEAT_S: "3600",
    });
    try {
      rig.res.setFull(true);
      rig.emit(stateEvent("live"));
      await sleep(100);
      expect(rig.lines.filter((l) => l.msg === "sse client stalled")).toHaveLength(0);
      expect(rig.res.destroyed).toBe(false);
      expect(rig.metrics.render()).not.toContain("quorum_sse_stalled_disconnects_total 1");
    } finally {
      await rig.close();
    }
  });

  it("stops the heartbeat once the stream has ended, before close clears the interval", async () => {
    const rig = startStallRig({
      QUORUM_SSE_STALL_DEADLINE_MS: "0",
      QUORUM_SSE_HEARTBEAT_S: "0.1",
    });
    try {
      await sleep(300);
      expect(rig.res.chunks.filter((c) => c === ": ping\n\n").length).toBeGreaterThanOrEqual(1);
      // end() reaches close asynchronously once its data has flushed; a heartbeat in that
      // window would write to a stream that is already over.
      rig.res.writableEnded = true;
      const pings = rig.res.chunks.filter((c) => c === ": ping\n\n").length;
      await sleep(300);
      expect(rig.res.chunks.filter((c) => c === ": ping\n\n")).toHaveLength(pings);
    } finally {
      await rig.close();
    }
  });

  it("stops writing events once the stream has ended, before close unsubscribes", async () => {
    const rig = startStallRig({
      QUORUM_SSE_STALL_DEADLINE_MS: "0",
      QUORUM_SSE_HEARTBEAT_S: "3600",
    });
    try {
      rig.emit(stateEvent("live"));
      const written = rig.res.chunks.length;
      // A removed meeting ended the stream; close has not fired yet, so the subscription
      // is still live when the next event lands.
      rig.res.writableEnded = true;
      rig.emit(stateEvent("ended"));
      expect(rig.res.chunks).toHaveLength(written);
    } finally {
      await rig.close();
    }
  });

  it("destroys a stalled stream whose meeting was removed, without counting a drop", async () => {
    const meeting = new Meeting({ platform: "companion", bufferSize: 10 });
    const rig = startStallRig(
      { QUORUM_SSE_STALL_DEADLINE_MS: "50", QUORUM_SSE_HEARTBEAT_S: "3600" },
      meeting,
    );
    try {
      rig.res.setFull(true);
      meeting.setState("live");
      rig.registry.remove(meeting.id);
      expect(rig.res.writableEnded).toBe(true);
      await sleep(120);
      expect(rig.res.destroyed).toBe(true);
      const text = rig.metrics.render();
      expect(text).toContain('quorum_sse_clients{scope="meeting"} 0');
      expect(text).toContain("quorum_sse_stalled_disconnects_total 0");
      expect(rig.lines.filter((l) => l.msg === "sse client dropped after stall")).toHaveLength(0);
      expect(rig.lines.filter((l) => l.msg === "sse client disconnected")).toHaveLength(0);
    } finally {
      await rig.close();
    }
  });

  it("lifts the deadline when the stream drained without the drain event reaching it", async () => {
    const rig = startStallRig({
      QUORUM_SSE_STALL_DEADLINE_MS: "50",
      QUORUM_SSE_HEARTBEAT_S: "3600",
    });
    try {
      rig.res.setFull(true);
      rig.emit(stateEvent("live"));
      expect(rig.lines.filter((l) => l.msg === "sse client stalled")).toHaveLength(1);
      // The buffer emptied, but the drain event has not been delivered yet when the
      // deadline fires: the stream is kept, not dropped.
      rig.res.setFull(false);
      await sleep(120);
      expect(rig.res.destroyed).toBe(false);
      expect(rig.lines.filter((l) => l.msg === "sse client dropped after stall")).toHaveLength(0);
    } finally {
      await rig.close();
    }
  });
});
