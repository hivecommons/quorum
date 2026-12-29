import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ChunkGapError,
  isCompanionChannel,
  isSpeechStatus,
  parseTextSegment,
  type CompanionAdapter,
} from "./companion/adapter.js";
import { contractCapabilities } from "./capabilities.js";
import type { Config } from "./config.js";
import { QuorumError } from "./errors.js";
import type { Logger } from "./log.js";
import type { CompanionRoute, Metrics, SseScope } from "./metrics.js";
import type { QuorumEvent, StateEvent } from "./meeting.js";
import { createMcpServer } from "./mcp.js";
import type { Quorum } from "./service.js";
import { CONTRACT_VERSION, VERSION } from "./version.js";

/**
 * The loopback HTTP surface: `GET /healthz` (no auth; names the contract version and the
 * capability list, docs/contract.md "Capabilities"), `GET /readyz` (no auth, readiness from
 * the adapter connectivity probes), `POST /mcp` (MCP streamable HTTP, stateless, JSON responses),
 * `GET /events` (Server-Sent Events), `GET /metrics` (Prometheus text), and the companion
 * platform's `POST /companion/audio`, `GET /companion/outbox` and `POST /companion/speech`, plus
 * `POST /companion/segments` when QUORUM_COMPANION_TEXT_SEGMENTS is set (off by default).
 * Everything except /healthz and /readyz needs `Authorization: Bearer <token>`.
 */

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_INTERNAL = 500;
const HTTP_SERVICE_UNAVAILABLE = 503;
const MS_PER_S = 1000;
/** Least time between two `unauthorized request` warn lines. */
const UNAUTHORIZED_WARN_INTERVAL_MS = 60 * MS_PER_S;
/** Least time between two `mcp request rejected` warn lines. */
const MCP_REJECTED_WARN_INTERVAL_MS = 60 * MS_PER_S;
/** Least time between two `sse subscription rejected` warn lines. */
const SSE_REJECTED_WARN_INTERVAL_MS = 60 * MS_PER_S;
/** Least time between two `http client error` warn lines. */
const CLIENT_ERROR_WARN_INTERVAL_MS = 60 * MS_PER_S;
const SSE_RETRY_MS = 2000;
/** Longest `reason` kept from a companion speech report. */
const SPEECH_REASON_MAX_CHARS = 200;

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Constant-time bearer check: both sides are hashed first so lengths never leak. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  const presented = m?.[1]?.trim() ?? "";
  const ok = timingSafeEqual(digest(presented), digest(token));
  return ok && presented.length > 0;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

class BodyTooLarge extends Error {}

/** Reads the whole body; past `limit` the rest is drained (so the reply reaches the client). */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size <= limit) {
      chunks.push(buf);
    }
  }
  if (size > limit) {
    throw new BodyTooLarge();
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const text = (await readBody(req, limit)).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

/** A query parameter as a non-negative integer, or undefined when absent or malformed. */
function nonNegativeInt(raw: string | null): number | undefined {
  if (raw === null || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

export interface HttpOptions {
  quorum: Quorum;
  config: Config;
  log: Logger;
  token: string;
  companion?: CompanionAdapter;
  metrics?: Metrics;
}

export function createHttpServer(opts: HttpOptions): Server {
  const { quorum, config, log, token, companion, metrics } = opts;

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      warnMcpRejected(req, HTTP_METHOD_NOT_ALLOWED);
      sendJson(
        res,
        HTTP_METHOD_NOT_ALLOWED,
        {
          jsonrpc: "2.0",
          error: { code: -32000, message: "quorum serves stateless MCP: POST only" },
          id: null,
        },
        { Allow: "POST" },
      );
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req, config.maxBodyBytes);
    } catch (err) {
      const tooLarge = err instanceof BodyTooLarge;
      const status = tooLarge ? HTTP_TOO_LARGE : HTTP_BAD_REQUEST;
      warnMcpRejected(req, status);
      sendJson(res, status, {
        jsonrpc: "2.0",
        error: { code: -32700, message: tooLarge ? "request body too large" : "parse error" },
        id: null,
      });
      return;
    }
    const server = createMcpServer(quorum, log, metrics);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  function handleEvents(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (req.method !== "GET") {
      warnSseRejected(req, HTTP_METHOD_NOT_ALLOWED);
      sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: "GET only" }, { Allow: "GET" });
      return;
    }
    const meetingId = url.searchParams.get("meeting_id") || undefined;
    const afterRaw = url.searchParams.get("after_seq");
    const afterSeq = afterRaw === null ? undefined : nonNegativeInt(afterRaw);
    if (afterRaw !== null && afterSeq === undefined) {
      warnSseRejected(req, HTTP_BAD_REQUEST);
      sendJson(res, HTTP_BAD_REQUEST, { error: "after_seq must be a non-negative integer" });
      return;
    }
    const registry = quorum.registry;
    const meeting = meetingId ? registry.get(meetingId) : undefined;
    if (meetingId && !meeting) {
      warnSseRejected(req, HTTP_NOT_FOUND);
      sendJson(res, HTTP_NOT_FOUND, { error: `no meeting ${meetingId}` });
      return;
    }
    res.writeHead(HTTP_OK, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: ${SSE_RETRY_MS}\n\n`);
    // The stream is established: from here to close it holds a place in quorum_sse_clients and
    // logs, so a consumer that attaches, flaps or vanishes leaves a trace beside the tool calls.
    const scope: SseScope = meeting ? "meeting" : "all";
    metrics?.sseClientConnected(scope);
    log.info("sse client connected", { scope });
    // Backpressure: res.write() returning false means the socket cannot take more data, and a
    // consumer that stops reading while its socket stays open would otherwise make Node buffer
    // the stream without bound while every gauge, counter and log line still reports the feed
    // healthy. The first refused write logs one warn and starts a deadline
    // (QUORUM_SSE_STALL_DEADLINE_MS; 0 off); a stream that has not drained by then is dropped —
    // its consumer's documented recovery is to resubscribe with after_seq, since every event
    // carries a seq and replayAfter exists for exactly that.
    let stalled = false;
    let droppedStalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const clearStall = (): void => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
      stalled = false;
    };
    const dropStalled = (): void => {
      stallTimer = undefined;
      if (!stalled || res.destroyed) {
        return;
      }
      // end() (a removed meeting) makes writableNeedDrain read false with the buffer still full,
      // and close only fires once that data flushes. Still open at the deadline, the stream is
      // destroyed; quorum had already closed it, so it is not counted as a stall drop.
      if (res.writableEnded) {
        res.destroy();
        return;
      }
      if (!res.writableNeedDrain) {
        // Drained since the stall was noted, without the drain event reaching us yet: the
        // consumer is reading again, so the deadline is lifted rather than enforced.
        clearStall();
        return;
      }
      droppedStalled = true;
      metrics?.sseStalledDisconnect();
      log.info("sse client dropped after stall", { scope });
      // Destroying (not end()) frees the buffer at once: end() would queue its finish behind
      // data a consumer that never reads cannot receive, and the close cleanup below would
      // wait on it.
      res.destroy();
    };
    const noteBackpressure = (): void => {
      if (stalled || res.destroyed || config.sseStallDeadlineMs === 0) {
        return;
      }
      stalled = true;
      log.warn("sse client stalled", { scope, deadline_ms: config.sseStallDeadlineMs });
      stallTimer = setTimeout(dropStalled, config.sseStallDeadlineMs);
    };
    res.on("drain", clearStall);
    const write = (e: QuorumEvent): void => {
      if (res.destroyed || res.writableEnded) {
        return; // a stream already dropped or ended; its consumer resubscribes with after_seq
      }
      const id = "seq" in e ? `id: ${e.seq}\n` : "";
      if (!res.write(`${id}data: ${JSON.stringify(e)}\n\n`)) {
        noteBackpressure();
      }
      metrics?.sseEventSent();
    };
    const current = (m: {
      id: string;
      state: StateEvent["state"];
      reason: string | undefined;
    }): StateEvent => ({
      type: "state",
      meeting_id: m.id,
      state: m.state,
      ...(m.reason ? { reason: m.reason } : {}),
    });

    let unsubscribe: () => void;
    if (meeting) {
      write(current(meeting));
      if (afterSeq !== undefined) {
        meeting.replayAfter(afterSeq).forEach(write);
      }
      unsubscribe = meeting.onEvent(write);
    } else {
      for (const m of registry.all().filter((x) => !x.terminal)) {
        write(
          m.state === "requested" && m.platform === "discord"
            ? { ...current(m), platform: "discord", guild_id: m.guildId, channel_id: m.channelId }
            : current(m),
        );
      }
      unsubscribe = registry.onEvent(write);
    }
    const offRemoved = registry.onRemoved((id) => {
      if (meeting && id === meeting.id) {
        res.end();
      }
    });
    const heartbeat = setInterval(() => {
      // The interval is cleared on close, but end() (a removed meeting) and destroy() (a dropped
      // stall) both reach close asynchronously: a heartbeat written in that window would write
      // to a stream that is already over.
      if (res.writableEnded || res.destroyed) {
        return;
      }
      if (!res.write(": ping\n\n")) {
        noteBackpressure();
      }
    }, config.sseHeartbeatS * MS_PER_S);
    res.on("close", () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
      }
      clearInterval(heartbeat);
      unsubscribe();
      offRemoved();
      metrics?.sseClientDisconnected(scope);
      // A stream quorum ended itself (the meeting was removed) and a stream quorum dropped after
      // a stall (its own line above) are quorum's own closes; any other close is the consumer
      // going away, which nothing else records. A shutdown (the server has stopped listening)
      // destroys the socket too, so it is quorum's own close and not logged either.
      if (!droppedStalled && !res.writableEnded && server.listening) {
        log.info("sse client disconnected", { scope });
      }
    });
  }

  /** The companion meeting a /companion request names, or undefined after answering an error. */
  function companionMeeting(res: ServerResponse, url: URL) {
    const meetingId = url.searchParams.get("meeting_id") ?? "";
    const meeting = meetingId ? quorum.registry.get(meetingId) : undefined;
    if (!meeting) {
      sendJson(res, HTTP_NOT_FOUND, { error: `no meeting ${meetingId}` });
      return undefined;
    }
    if (meeting.platform !== "companion") {
      sendJson(res, HTTP_BAD_REQUEST, { error: `meeting ${meetingId} is not a companion meeting` });
      return undefined;
    }
    return meeting;
  }

  /**
   * Counts a companion request quorum answers with a 4xx or 5xx. A refused text segment or audio
   * chunk leaves no log line, so without this an operator cannot tell a companion whose requests
   * quorum rejects from one that stopped sending.
   */
  function countRejected(res: ServerResponse, route: CompanionRoute): void {
    if (!metrics) {
      return;
    }
    res.on("finish", () => {
      if (res.statusCode >= HTTP_BAD_REQUEST) {
        metrics.companionRejected(route, res.statusCode);
      }
    });
  }

  /**
   * Counts an /mcp request quorum answers with a 4xx or 5xx. A request refused at the transport
   * layer (wrong method, unparseable or oversized body) never becomes a tool call, so without
   * this an operator cannot tell an MCP client whose requests are rejected at the door from one
   * that stopped calling tools.
   */
  function countMcpRejected(res: ServerResponse): void {
    if (!metrics) {
      return;
    }
    res.on("finish", () => {
      if (res.statusCode >= HTTP_BAD_REQUEST) {
        metrics.mcpRejected(res.statusCode);
      }
    });
  }

  /**
   * Counts an /events subscription quorum answers with a 4xx or 5xx. A refused subscription
   * (wrong method, malformed after_seq, unknown meeting) never establishes a stream, so without
   * this an operator cannot tell an events consumer whose subscribes quorum rejects from one
   * that stopped connecting: quorum_sse_clients reads 0 either way.
   */
  function countEventsRejected(res: ServerResponse): void {
    if (!metrics) {
      return;
    }
    res.on("finish", () => {
      if (res.statusCode >= HTTP_BAD_REQUEST) {
        metrics.eventsRejected(res.statusCode);
      }
    });
  }

  /**
   * One warn line a minute at most while /mcp refuses requests before they become tool calls: a
   * client whose requests are rejected retries every request, so one line is enough to see it in
   * stderr. Only the method and status are logged, never any body content.
   */
  let lastMcpRejectedWarnMs = 0;
  function warnMcpRejected(req: IncomingMessage, status: number): void {
    const now = Date.now();
    if (now - lastMcpRejectedWarnMs < MCP_REJECTED_WARN_INTERVAL_MS) {
      return;
    }
    lastMcpRejectedWarnMs = now;
    log.warn("mcp request rejected", { method: req.method, status });
  }

  /**
   * One warn line a minute at most while /events refuses subscriptions before a stream is
   * established: a consumer whose subscribes are rejected reconnects immediately, so one line is
   * enough to see it in stderr. Only the method and status are logged, never the meeting_id or
   * any other caller input.
   */
  let lastSseRejectedWarnMs = 0;
  function warnSseRejected(req: IncomingMessage, status: number): void {
    const now = Date.now();
    if (now - lastSseRejectedWarnMs < SSE_REJECTED_WARN_INTERVAL_MS) {
      return;
    }
    lastSseRejectedWarnMs = now;
    log.warn("sse subscription rejected", { method: req.method, status });
  }

  /**
   * One warn line a minute at most while the bearer check refuses requests: a client with the
   * wrong token retries every request, so one line is enough to see it in stderr. The presented
   * token is never logged (and `addSecret` would redact it); only the method and path are.
   */
  let lastUnauthorizedWarnMs = 0;
  function warnUnauthorized(req: IncomingMessage, url: URL): void {
    const now = Date.now();
    if (now - lastUnauthorizedWarnMs < UNAUTHORIZED_WARN_INTERVAL_MS) {
      return;
    }
    lastUnauthorizedWarnMs = now;
    log.warn("unauthorized request", { method: req.method, path: url.pathname });
  }

  function companionError(res: ServerResponse, err: unknown): void {
    if (err instanceof ChunkGapError) {
      sendJson(res, HTTP_CONFLICT, { error: err.message, expected_seq: err.expected });
    } else if (err instanceof BodyTooLarge) {
      sendJson(res, HTTP_TOO_LARGE, {
        error: `a chunk must be at most ${config.companionMaxChunkBytes} bytes`,
      });
    } else if (err instanceof QuorumError) {
      sendJson(res, err.code === "not_live" ? HTTP_CONFLICT : HTTP_BAD_REQUEST, {
        error: err.message,
        code: err.code,
      });
    } else {
      log.error("companion request failed", { error: String(err) });
      sendJson(res, HTTP_INTERNAL, { error: "internal error" });
    }
  }

  async function handleCompanionAudio(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    adapter: CompanionAdapter,
  ): Promise<void> {
    if (req.method !== "POST") {
      sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: "POST only" }, { Allow: "POST" });
      return;
    }
    const channel = url.searchParams.get("channel");
    if (!isCompanionChannel(channel)) {
      sendJson(res, HTTP_BAD_REQUEST, { error: "channel must be call or mic" });
      return;
    }
    const seq = nonNegativeInt(url.searchParams.get("seq"));
    if (seq === undefined) {
      sendJson(res, HTTP_BAD_REQUEST, { error: "seq must be a non-negative integer" });
      return;
    }
    const meeting = companionMeeting(res, url);
    if (!meeting) {
      return;
    }
    try {
      const body = await readBody(req, config.companionMaxChunkBytes);
      sendJson(res, HTTP_OK, adapter.audio(meeting, channel, seq, body));
    } catch (err) {
      companionError(res, err);
    }
  }

  function handleCompanionOutbox(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    adapter: CompanionAdapter,
  ): void {
    if (req.method !== "GET") {
      sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: "GET only" }, { Allow: "GET" });
      return;
    }
    const afterRaw = url.searchParams.get("after");
    const after = afterRaw === null ? 0 : nonNegativeInt(afterRaw);
    if (after === undefined) {
      sendJson(res, HTTP_BAD_REQUEST, { error: "after must be a non-negative integer" });
      return;
    }
    const meeting = companionMeeting(res, url);
    if (!meeting) {
      return;
    }
    try {
      sendJson(res, HTTP_OK, adapter.outbox(meeting, after));
    } catch (err) {
      companionError(res, err);
    }
  }

  /**
   * A transcribed utterance from a companion that transcribes on the person's own computer
   * (spike B): ?meeting_id=&channel=call|mic&seq=N, JSON body {start_ms, end_ms, text}. Off
   * unless QUORUM_COMPANION_TEXT_SEGMENTS is set: the route then answers 404, as it always did.
   */
  async function handleCompanionSegments(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    adapter: CompanionAdapter,
  ): Promise<void> {
    if (req.method !== "POST") {
      sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: "POST only" }, { Allow: "POST" });
      return;
    }
    const channel = url.searchParams.get("channel");
    if (!isCompanionChannel(channel)) {
      sendJson(res, HTTP_BAD_REQUEST, { error: "channel must be call or mic" });
      return;
    }
    const seq = nonNegativeInt(url.searchParams.get("seq"));
    if (seq === undefined) {
      sendJson(res, HTTP_BAD_REQUEST, { error: "seq must be a non-negative integer" });
      return;
    }
    const meeting = companionMeeting(res, url);
    if (!meeting) {
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req, config.companionMaxChunkBytes);
    } catch (err) {
      sendJson(res, err instanceof BodyTooLarge ? HTTP_TOO_LARGE : HTTP_BAD_REQUEST, {
        error: err instanceof BodyTooLarge ? "request body too large" : "invalid JSON body",
      });
      return;
    }
    const segment = parseTextSegment(body);
    if (!segment) {
      sendJson(res, HTTP_BAD_REQUEST, {
        error: "body must be {start_ms, end_ms, text} with end_ms >= start_ms",
      });
      return;
    }
    try {
      sendJson(res, HTTP_OK, adapter.textSegment(meeting, channel, seq, segment));
    } catch (err) {
      companionError(res, err);
    }
  }

  /** The companion reports a spoken clip: ?id=N&status=played|failed[&reason=...]. */
  function handleCompanionSpeech(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    adapter: CompanionAdapter,
  ): void {
    if (req.method !== "POST") {
      sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: "POST only" }, { Allow: "POST" });
      return;
    }
    const id = nonNegativeInt(url.searchParams.get("id"));
    if (id === undefined) {
      sendJson(res, HTTP_BAD_REQUEST, { error: "id must be a non-negative integer" });
      return;
    }
    const status = url.searchParams.get("status");
    if (!isSpeechStatus(status)) {
      sendJson(res, HTTP_BAD_REQUEST, { error: "status must be played or failed" });
      return;
    }
    const reason = (url.searchParams.get("reason") ?? "").slice(0, SPEECH_REASON_MAX_CHARS);
    const meeting = companionMeeting(res, url);
    if (!meeting) {
      return;
    }
    try {
      const accepted = adapter.speechReport(meeting, id, status, reason);
      sendJson(res, HTTP_OK, { id, accepted });
    } catch (err) {
      companionError(res, err);
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://quorum.local");
    if (url.pathname === "/healthz") {
      sendJson(res, HTTP_OK, {
        ok: true,
        version: VERSION,
        contract: CONTRACT_VERSION,
        capabilities: contractCapabilities(config),
      });
      return;
    }
    // Readiness, not liveness: the same adapter probes /metrics renders, readable without the
    // bearer token so a supervisor can tell "listening but cannot serve meetings" from "down".
    // 200 while every registered adapter reports connected, 503 naming the ones that do not.
    if (url.pathname === "/readyz") {
      const disconnected = (metrics?.adapterStatus() ?? [])
        .filter((a) => !a.connected)
        .map((a) => a.name);
      sendJson(res, disconnected.length === 0 ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE, {
        ready: disconnected.length === 0,
        disconnected,
      });
      return;
    }
    if (!bearerMatches(req.headers.authorization, token)) {
      metrics?.httpUnauthorized();
      warnUnauthorized(req, url);
      sendJson(res, HTTP_UNAUTHORIZED, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }
    if (url.pathname === "/mcp") {
      countMcpRejected(res);
      handleMcp(req, res).catch((err: unknown) => {
        log.error("mcp request failed", { error: String(err) });
        if (!res.headersSent) {
          sendJson(res, HTTP_INTERNAL, {
            jsonrpc: "2.0",
            error: { code: -32603, message: "internal error" },
            id: null,
          });
        } else {
          res.end();
        }
      });
      return;
    }
    if (metrics && url.pathname === "/metrics") {
      if (req.method !== "GET") {
        sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: "GET only" }, { Allow: "GET" });
        return;
      }
      res.writeHead(HTTP_OK, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(metrics.render());
      return;
    }
    if (url.pathname === "/events") {
      countEventsRejected(res);
      handleEvents(req, res, url);
      return;
    }
    if (companion && config.companionTextSegments && url.pathname === "/companion/segments") {
      countRejected(res, "segments");
      void handleCompanionSegments(req, res, url, companion);
      return;
    }
    if (companion && url.pathname === "/companion/audio") {
      countRejected(res, "audio");
      void handleCompanionAudio(req, res, url, companion);
      return;
    }
    if (companion && url.pathname === "/companion/outbox") {
      countRejected(res, "outbox");
      handleCompanionOutbox(req, res, url, companion);
      return;
    }
    if (companion && url.pathname === "/companion/speech") {
      countRejected(res, "speech");
      handleCompanionSpeech(req, res, url, companion);
      return;
    }
    sendJson(res, HTTP_NOT_FOUND, { error: "not found" });
  });
  // A request that fails HTTP parsing never reaches the handler above: with no clientError
  // listener Node's default answers the socket with a raw 400 and closes it, and nothing else
  // moves — no log line, no counter. The realistic case is the documented off-loopback
  // deployment's TLS-terminating proxy misconfigured into forwarding TLS bytes to this
  // cleartext listener: every client of every route fails while a direct /healthz stays green
  // and every runbook series reads flat. Mirror the 401 and /mcp door refusals, bounded the
  // same way: count every one, say why once a minute, and log only the parser error code and
  // the remote address family — never request bytes, paths or addresses.
  let lastClientErrorWarnMs = 0;
  server.on("clientError", (err, socket) => {
    metrics?.httpClientError();
    const now = Date.now();
    if (now - lastClientErrorWarnMs >= CLIENT_ERROR_WARN_INTERVAL_MS) {
      lastClientErrorWarnMs = now;
      log.warn("http client error", {
        code: (err as NodeJS.ErrnoException).code ?? "unknown",
        remote: (socket as Socket).remoteFamily ?? "unknown",
      });
    }
    // Today's wire behavior, kept: a raw 400 on a socket that can still take it, else nothing.
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } else {
      socket.destroy();
    }
  });
  return server;
}
