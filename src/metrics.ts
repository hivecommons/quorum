/**
 * Dependency-free Prometheus metrics, served by `GET /metrics` (docs/contract.md). Every label
 * value comes from a fixed set (the contract tool list, three upstream services, three adapters,
 * ok/error, the companion routes, status codes and channels, the seven meeting states and five platforms, the two
 * chat delivery verdicts, the two listening-tone outcomes, the Vexa websocket events, the egress relay loss reasons, the scheduled-join outcomes,
 
 * the build's own version constants), never from caller input: no meeting ids, user ids, URLs or error strings.
 */

import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ChatDelivery } from "./adapter.js";
import type { Meeting, Platform } from "./meeting.js";
import { TOOLS } from "./mcp.js";
import { CONTRACT_VERSION, VERSION } from "./version.js";

export type Outcome = "ok" | "error";
export type UpstreamService = "transcribe" | "tts" | "vexa";
/** Why spoken audio never reached the channel, even though the `say` call may have answered ok. */
export type SayDeliveryReason = "synthesize_skip" | "playback_error";
/** What became of a listening tone quorum tried to play. */
export type SayToneOutcome = "played" | "dropped";
export type AdapterName = "discord" | "vexa" | "companion";
/** Adapters whose audio quorum transcribes itself (Vexa transcribes in its own bot). */
export type TranscribingAdapter = "discord" | "companion";
export type CompanionRoute = "audio" | "segments" | "outbox" | "speech";
/** The two companion audio channels: the call's remote speakers, or the local mic. */
export type CompanionChannel = "call" | "mic";
/** The two `/events` subscription modes: one meeting's stream, or every meeting's. */
export type SseScope = "meeting" | "all";
/** Vexa gateway websocket lifecycle events, counted at the log site that names each one. */
export type VexaWsEvent = "reconnect" | "dropped_frame" | "pong_timeout" | "error";
/**
 * Why a Discord voice connection's egress UDP relay was lost: the proxy dropped the association
 * (`lost`), or a replacement association never came up (`setup_failed`).
 */
export type EgressRelayLossReason = "lost" | "setup_failed";
/** The outcome of a scheduled join at fire time: it ran, or it failed and the meeting started without the bot. */
export type ScheduledJoinOutcome = "fired" | "failed";

/** Status codes the companion routes answer with; any other is recorded as `other`. */
const COMPANION_STATUSES = new Set(["400", "404", "405", "409", "413", "500"]);

/** Status codes /mcp refuses a request with before it becomes a tool call; other is `other`. */
const MCP_STATUSES = new Set(["400", "405", "413"]);

/** Status codes /events refuses a subscription with before a stream is established; other is `other`. */
const EVENTS_STATUSES = new Set(["400", "404", "405"]);

/** Seconds; spans a cached local call to a transcription request that runs into its timeout. */
export const DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
] as const;

const MS_PER_S = 1000;
const NS_PER_MS = 1e6;
const NS_PER_S = 1e9;

/** How often the event-loop delay histogram samples; each raw sample includes this interval. */
const LAG_RESOLUTION_MS = 10;
/** The window `quorum_event_loop_lag_seconds` averages over. */
export const LAG_WINDOW_MS = 60_000;

/** The platforms each adapter serves, for the chat series seeded when it registers. */
const CHAT_PLATFORMS: Record<AdapterName, readonly Platform[]> = {
  vexa: ["google_meet", "teams", "zoom"],
  discord: ["discord"],
  companion: ["companion"],
};

type Labels = Record<string, string>;

interface Histogram {
  counts: number[];
  sum: number;
  count: number;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function renderLabels(labels: Labels, extra?: Labels): string {
  const all = { ...labels, ...extra };
  const parts = Object.entries(all).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
}

/** Series key for a label set; label names are always passed in the same order per metric. */
function keyOf(labels: Labels): string {
  return Object.entries(labels)
    .map(([k, v]) => `${k}\u0000${v}`)
    .join("\u0001");
}

class CounterFamily {
  private readonly series = new Map<string, { labels: Labels; value: number }>();

  constructor(
    private readonly name: string,
    private readonly help: string,
  ) {}

  /** Creates a series at 0, so a scraper's increase() sees the first event rather than missing it. */
  seed(labels: Labels): void {
    this.add(labels, 0);
  }

  inc(labels: Labels): void {
    this.add(labels, 1);
  }

  private add(labels: Labels, delta: number): void {
    const k = keyOf(labels);
    const s = this.series.get(k);
    if (s) {
      s.value += delta;
    } else {
      this.series.set(k, { labels, value: delta });
    }
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${renderLabels(labels)} ${value}`);
    }
    return lines;
  }
}

class HistogramFamily {
  private readonly series = new Map<string, { labels: Labels; h: Histogram }>();

  constructor(
    private readonly name: string,
    private readonly help: string,
  ) {}

  observe(labels: Labels, value: number): void {
    const k = keyOf(labels);
    let s = this.series.get(k);
    if (!s) {
      s = { labels, h: { counts: DURATION_BUCKETS.map(() => 0), sum: 0, count: 0 } };
      this.series.set(k, s);
    }
    DURATION_BUCKETS.forEach((le, i) => {
      if (value <= le) {
        s.h.counts[i] = (s.h.counts[i] ?? 0) + 1;
      }
    });
    s.h.sum += value;
    s.h.count += 1;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const { labels, h } of this.series.values()) {
      DURATION_BUCKETS.forEach((le, i) => {
        lines.push(`${this.name}_bucket${renderLabels(labels, { le: String(le) })} ${h.counts[i]}`);
      });
      lines.push(`${this.name}_bucket${renderLabels(labels, { le: "+Inf" })} ${h.count}`);
      lines.push(`${this.name}_sum${renderLabels(labels)} ${h.sum}`);
      lines.push(`${this.name}_count${renderLabels(labels)} ${h.count}`);
    }
    return lines;
  }
}

class GaugeFamily {
  private readonly series = new Map<string, { labels: Labels; value: number }>();

  constructor(
    private readonly name: string,
    private readonly help: string,
  ) {}

  /** Creates a series at 0, so a scrape reads 0 rather than a missing series before any inc. */
  seed(labels: Labels): void {
    this.add(labels, 0);
  }

  inc(labels: Labels): void {
    this.add(labels, 1);
  }

  dec(labels: Labels): void {
    this.add(labels, -1);
  }

  private add(labels: Labels, delta: number): void {
    const k = keyOf(labels);
    const s = this.series.get(k);
    if (s) {
      s.value += delta;
    } else {
      this.series.set(k, { labels, value: delta });
    }
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${renderLabels(labels)} ${value}`);
    }
    return lines;
  }
}

/**
 * Mean event-loop lag over the last completed window (the running one until the first completes).
 * A mean over the process lifetime would bury a few saturated minutes under days of idle, and
 * resetting on read would let one scraper empty another's sample, so a timer rolls the window.
 */
class EventLoopLag {
  private readonly histogram = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
  private completed: number | undefined;

  constructor() {
    this.histogram.enable();
    setInterval(() => {
      this.completed = this.running();
      this.histogram.reset();
    }, LAG_WINDOW_MS).unref();
  }

  seconds(): number {
    return this.completed ?? this.running();
  }

  private running(): number {
    // An empty histogram's mean is NaN.
    if (this.histogram.count === 0) {
      return 0;
    }
    return Math.max(0, this.histogram.mean - LAG_RESOLUTION_MS * NS_PER_MS) / NS_PER_S;
  }
}

export class Metrics {
  private readonly toolCalls = new CounterFamily(
    "quorum_tool_calls_total",
    "MCP tool calls by contract tool and outcome.",
  );
  private readonly toolDuration = new HistogramFamily(
    "quorum_tool_call_duration_seconds",
    "MCP tool call duration by contract tool.",
  );
  private readonly upstreamRequests = new CounterFamily(
    "quorum_upstream_requests_total",
    "Requests to upstream services by service and outcome (ok: a usable 2xx answer).",
  );
  private readonly upstreamDuration = new HistogramFamily(
    "quorum_upstream_duration_seconds",
    "Upstream request duration by service.",
  );
  private readonly segmentsDropped = new CounterFamily(
    "quorum_transcript_segments_dropped_total",
    "Speech segments lost from the transcript because transcription failed after every retry.",
  );
  private readonly audioPacketsDropped = new CounterFamily(
    "quorum_audio_packets_dropped_total",
    "Opus packets that could not be decoded, so their speech was lost before transcription.",
  );
  private readonly denoiserFallbacks = new CounterFamily(
    "quorum_audio_denoiser_fallback_total",
    "Speaker streams whose RNNoise denoiser failed and fell back to the energy gate.",
  );
  private readonly companionRejections = new CounterFamily(
    "quorum_companion_requests_rejected_total",
    "Companion requests answered with a 4xx or 5xx status, by route and status.",
  );
  private readonly unauthorizedRequests = new CounterFamily(
    "quorum_http_unauthorized_total",
    "Requests answered 401 because the bearer token did not match.",
  );
  private readonly httpClientErrors = new CounterFamily(
    "quorum_http_client_errors_total",
    "Connections whose request failed HTTP parsing at the listener, so no route ever ran.",
  );
  private readonly sayDeliveryFailures = new CounterFamily(
    "quorum_say_delivery_failures_total",
    "Spoken audio quorum did not deliver, by reason: a sentence skipped because its synthesis failed, or a speech clip the audio player could not play or never finished, so the playback safety timer cut it.",
  );
  private readonly sayTones = new CounterFamily(
    "quorum_say_tones_total",
    "Listening tones (say.tone) quorum tried to play, by adapter and outcome; a deliberate skip (speech in progress, no voice) is not counted.",
  );
  private readonly chatLines = new CounterFamily(
    "quorum_chat_lines_total",
    "Lines chat.post handed to a platform, by platform and delivery verdict (unconfirmed includes every line posted without confirm).",
  );
  private readonly discordVoiceRejoins = new CounterFamily(
    "quorum_discord_voice_rejoins_total",
    "Discord voice connections the watchdog rejoined after a stall.",
  );
  private readonly egressUdpRelayLosses = new CounterFamily(
    "quorum_egress_udp_relay_losses_total",
    "Egress UDP relays Discord voice lost, by reason: the proxy dropped the association, or a replacement never came up. Each is an audio gap while the meeting stays live.",
  );
  private readonly egressTunnelFailures = new CounterFamily(
    "quorum_egress_tunnel_failures_total",
    "TCP tunnels (fetch and websocket) the egress proxy refused or failed to open.",
  );
  private readonly discordVoiceFailures = new CounterFamily(
    "quorum_discord_voice_failures_total",
    "Discord meetings that ended failed/audio_connection_lost because the voice connection died.",
  );
  private readonly outboxEvictions = new CounterFamily(
    "quorum_companion_outbox_lines_evicted_total",
    "Chat lines evicted from a companion outbox that had reached QUORUM_COMPANION_OUTBOX_MAX.",
  );
  private readonly mcpRejections = new CounterFamily(
    "quorum_mcp_requests_rejected_total",
    "MCP requests rejected at the /mcp transport layer (wrong method, unparseable or oversized body), by status.",
  );
  private readonly eventsRejections = new CounterFamily(
    "quorum_http_events_rejected_total",
    "SSE /events subscriptions rejected before a stream was established (wrong method, malformed after_seq, unknown meeting), by status.",
  );
  private readonly sseClients = new GaugeFamily(
    "quorum_sse_clients",
    "SSE /events streams currently connected, by subscription scope.",
  );
  private readonly sseEventsSent = new CounterFamily(
    "quorum_sse_events_sent_total",
    "SSE events written to connected /events streams, snapshot and replay included.",
  );
  private readonly sseStalledDisconnects = new CounterFamily(
    "quorum_sse_stalled_disconnects_total",
    "SSE /events streams quorum dropped because their consumer stopped reading (the write buffer stayed full past the stall deadline).",
  );
  private readonly vexaWsEvents = new CounterFamily(
    "quorum_vexa_ws_events_total",
    "Vexa gateway websocket lifecycle events by event.",
  );
  private readonly vexaResyncFailures = new CounterFamily(
    "quorum_vexa_resync_failures_total",
    "Live Meet, Teams and Zoom meetings whose REST re-read after a Vexa websocket reconnect failed twice. Each keeps its pre-outage state: one that ended while the feed was down stays live.",
  );
  private readonly companionVadDrops = new CounterFamily(
    "quorum_companion_vad_dropped_total",
    "Companion utterances the energy VAD discarded as noise (speech under QUORUM_COMPANION_MIN_SPEECH_MS), by channel: audio never sent to transcription.",
  );
  private readonly companionWatchdogFires = new CounterFamily(
    "quorum_companion_watchdog_fires_total",
    "Companion meetings the staleness watchdog ended as failed/companion_lost because the companion window stopped fetching its outbox.",
  );
  private readonly scheduledJoins = new CounterFamily(
    "quorum_scheduled_joins_total",
    "Scheduled joins by outcome at fire time: fired, or failed so the meeting started without the bot.",
  );
  private readonly adapters = new Map<AdapterName, () => boolean>();
  private meetingsProvider: (() => readonly Meeting[]) | undefined;
  private schedulesProvider: (() => number) | undefined;
  /** Unix seconds captured once at construction, so a jump between scrapes means a restart. */
  private readonly startedAtSec = Math.floor(Date.now() / MS_PER_S);
  private readonly eventLoopLag = new EventLoopLag();

  /** `tool` must already be bounded to the contract list (see boundedToolName in mcp.ts). */
  toolCall(tool: string, outcome: Outcome, durationMs: number): void {
    this.toolCalls.inc({ tool, outcome });
    this.toolDuration.observe({ tool }, durationMs / MS_PER_S);
  }

  upstream(service: UpstreamService, outcome: Outcome, durationMs: number): void {
    this.upstreamRequests.inc({ service, outcome });
    this.upstreamDuration.observe({ service }, durationMs / MS_PER_S);
  }

  /** A segment of speech that never reaches the transcript: every transcription try failed. */
  segmentDropped(adapter: TranscribingAdapter): void {
    this.segmentsDropped.inc({ adapter });
  }

  /**
   * A Discord Opus packet that could not be decoded: 20 ms of a speaker's speech lost before
   * transcription was ever attempted (label-free: a per-speaker label would be unbounded).
   */
  audioPacketDropped(): void {
    this.audioPacketsDropped.inc({});
  }

  /** A speaker stream whose RNNoise failed at runtime and now runs on the energy gate alone. */
  denoiserFallback(): void {
    this.denoiserFallbacks.inc({});
  }

  /** A companion request quorum refused or failed; `status` is the HTTP status it answered. */
  companionRejected(route: CompanionRoute, status: number): void {
    const code = String(status);
    this.companionRejections.inc({ route, status: COMPANION_STATUSES.has(code) ? code : "other" });
  }

  /** A request whose bearer token did not match; counted before any route runs (no route label). */
  httpUnauthorized(): void {
    this.unauthorizedRequests.inc({});
  }

  /**
   * A connection whose request failed HTTP parsing, refused before any route ran (no code or
   * remote label: the parser's error codes are an open set, so only the log line names one).
   */
  httpClientError(): void {
    this.httpClientErrors.inc({});
  }

  /** Speech quorum meant to play but did not deliver: a sentence skipped, or playback that failed. */
  sayDeliveryFailed(reason: SayDeliveryReason): void {
    this.sayDeliveryFailures.inc({ reason });
  }

  /** A listening tone quorum tried to play: it sounded, or it never did. */
  sayTone(platform: AdapterName, outcome: SayToneOutcome): void {
    this.sayTones.inc({ platform, outcome });
  }

  /** A line `chat.post` handed to a platform; a failed send throws and is a tool error instead. */
  chatLine(platform: Platform, delivery: ChatDelivery): void {
    this.chatLines.inc({ platform, delivery });
  }

  /**
   * The Discord voice watchdog rejoined a channel after a stall. Label-free on purpose: a per-guild
   * or per-channel label would be unbounded.
   */
  discordVoiceRejoin(): void {
    this.discordVoiceRejoins.inc({});
  }

  /** A Discord meeting ended failed/audio_connection_lost: the rejoin failed or the voice died again. */
  discordVoiceFailure(): void {
    this.discordVoiceFailures.inc({});
  }

  /**
   * A Discord voice connection's egress UDP relay was lost: the proxy dropped the association, or
   * a replacement association failed to set up. Counted where the loss is retried
   * (recoverLostRelay in src/discord/runtime.ts), not where the error is merely logged: the
   * meeting stays live through a re-arm, so no other Discord signal moves.
   */
  egressUdpRelayLost(reason: EgressRelayLossReason): void {
    this.egressUdpRelayLosses.inc({ reason });
  }

  /** Exports the tunnel failure counter at 0: the runbook alerts on it, see {@link seedAlerted}. */
  egressProxyConfigured(): void {
    this.egressTunnelFailures.seed({});
  }

  /**
   * The egress proxy gave no TCP tunnel, for a fetch or a websocket. Label-free on purpose, like
   * the Discord voice counters: a label naming the destination would be unbounded.
   */
  egressTunnelFailed(): void {
    this.egressTunnelFailures.inc({});
  }

  /**
   * A chat line dropped from a companion outbox that had reached QUORUM_COMPANION_OUTBOX_MAX.
   * Exported at 0 once the companion adapter registers: the runbook alerts on it, see
   * {@link seedAlerted}.
   */
  companionOutboxEvicted(): void {
    this.outboxEvictions.inc({});
  }

  /**
   * A companion utterance the energy VAD discarded as noise (its speech never reached
   * QUORUM_COMPANION_MIN_SPEECH_MS), by channel; the audio never reached transcription, so no
   * other counter moves.
   */
  companionVadDropped(channel: CompanionChannel): void {
    this.companionVadDrops.inc({ channel });
  }

  /**
   * The companion staleness watchdog failed a meeting as companion_lost: the companion window
   * had not fetched its outbox for QUORUM_COMPANION_WATCHDOG_S. Label-free on purpose, like the
   * Discord voice counters: a label naming the meeting would be unbounded.
   */
  companionWatchdogFired(): void {
    this.companionWatchdogFires.inc({});
  }

  /**
   * An /mcp request quorum refused before it could become a tool call (wrong method, unparseable
   * or oversized body); `status` is the HTTP status it was answered with.
   */
  mcpRejected(status: number): void {
    const code = String(status);
    this.mcpRejections.inc({ status: MCP_STATUSES.has(code) ? code : "other" });
  }

  /**
   * An /events subscription quorum refused before a stream was established (wrong method,
   * malformed after_seq, unknown meeting); `status` is the HTTP status it was answered with.
   */
  eventsRejected(status: number): void {
    const code = String(status);
    this.eventsRejections.inc({ status: EVENTS_STATUSES.has(code) ? code : "other" });
  }

  constructor() {
    this.sseClients.seed({ scope: "meeting" });
    this.sseClients.seed({ scope: "all" });
    // /events exists on every listener, so its rejection statuses seed unconditionally: a series
    // born at 1 has no earlier sample, so a scraper's increase() would miss the first refusal
    // (#409, the convention sseClients above follows for the same route).
    for (const status of ["400", "404", "405", "other"]) {
      this.eventsRejections.seed({ status });
    }
    // Runbook-alerted, and /events needs no adapter: seeded from start so increase() counts the
    // first drop after a restart.
    this.sseStalledDisconnects.seed({});
    // Refused at the listener, before any route or adapter exists: seeded from start for the
    // same reason, so the first garbage after a restart is an increase(), not a new series.
    this.httpClientErrors.seed({});
    // The same every-listener class for a wrong bearer: the runbook's Auth row watches this
    // counter rise, so the first refusal after a restart must be an increase() (#513).
    this.unauthorizedRequests.seed({});
    // /mcp exists on every listener too, so its rejection statuses seed unconditionally like
    // the /events ones above: the runbook's MCP transport row watches them rise (#513).
    for (const status of ["400", "405", "413", "other"]) {
      this.mcpRejections.seed({ status });
    }
    // A tool call needs no adapter either, and the runbook's Tool errors row watches
    // {outcome="error"} rise: every contract tool's both outcomes seed from start, so a
    // scraper's increase() counts the first failed call after a restart (#513). The tool
    // label is bounded by TOOLS (an unknown name counts as "unknown", which stays unseeded:
    // a client calling outside the contract is not a quorum outage the runbook diagnoses).
    for (const tool of TOOLS) {
      this.toolCalls.seed({ tool: tool.name, outcome: "ok" });
      this.toolCalls.seed({ tool: tool.name, outcome: "error" });
    }
  }

  /** An SSE /events stream established; `scope` is its subscription mode. */
  sseClientConnected(scope: SseScope): void {
    this.sseClients.inc({ scope });
  }

  /** An SSE /events stream closed, by the consumer or by quorum ending it. */
  sseClientDisconnected(scope: SseScope): void {
    this.sseClients.dec({ scope });
  }

  /** One event written to a connected /events stream: snapshot, replay or live. */
  sseEventSent(): void {
    this.sseEventsSent.inc({});
  }

  /**
   * An SSE /events stream quorum dropped because its consumer stopped reading: the stream stayed
   * backpressured past QUORUM_SSE_STALL_DEADLINE_MS. Label-free on purpose, like the Discord
   * voice counters: a label naming the consumer or meeting would be unbounded.
   */
  sseStalledDisconnect(): void {
    this.sseStalledDisconnects.inc({});
  }

  /**
   * A Vexa gateway websocket lifecycle event, counted where it is logged: a re-open after a drop
   * (`reconnect`), a non-JSON frame (`dropped_frame`), a ping-watchdog termination
   * (`pong_timeout`) or a socket error (`error`).
   */
  vexaWsEvent(event: VexaWsEvent): void {
    this.vexaWsEvents.inc({ event });
  }

  /**
   * A Vexa reconnect resync gave up on a meeting: both reads failed, so nothing will move it out
   * of its stale state. Counted where `vexa: resync failed` is logged. Label-free on purpose, like
   * the Discord voice counters: a label naming the meeting would be unbounded.
   */
  vexaResyncFailed(): void {
    this.vexaResyncFailures.inc({});
  }

  /** Registers an adapter's connectivity, read on every scrape and by `GET /readyz`. */
  adapter(name: AdapterName, connected: () => boolean): void {
    this.adapters.set(name, connected);
    this.seedAlerted(name);
  }

  /**
   * The counters the degraded-meeting runbook alerts on, exported at 0 for what `adapter` uses.
   * A series born at 1 has no earlier sample, so Prometheus would not count that first event.
   * Seeded per adapter: one that is not configured keeps exporting no series.
   */
  private seedAlerted(adapter: AdapterName): void {
    for (const platform of CHAT_PLATFORMS[adapter]) {
      this.chatLines.seed({ platform, delivery: "confirmed" });
      this.chatLines.seed({ platform, delivery: "unconfirmed" });
    }
    this.sayTones.seed({ platform: adapter, outcome: "played" });
    this.sayTones.seed({ platform: adapter, outcome: "dropped" });
    const services: UpstreamService[] = adapter === "vexa" ? ["vexa"] : ["transcribe", "tts"];
    for (const service of services) {
      this.upstreamRequests.seed({ service, outcome: "ok" });
      this.upstreamRequests.seed({ service, outcome: "error" });
    }
    if (adapter === "vexa") {
      for (const event of ["reconnect", "dropped_frame", "pong_timeout", "error"] as const) {
        this.vexaWsEvents.seed({ event });
      }
      this.vexaResyncFailures.seed({});
      return;
    }
    this.segmentsDropped.seed({ adapter });
    if (adapter === "companion") {
      this.companionVadDrops.seed({ channel: "call" });
      this.companionVadDrops.seed({ channel: "mic" });
      this.companionWatchdogFires.seed({});
      // The runbook's Chat delivery row watches evictions rise, and a series born at 1 would
      // hide the first eviction after a restart (#513, #540).
      this.outboxEvictions.seed({});
      this.sayDeliveryFailures.seed({ reason: "playback_error" });
      // The companion routes exist only with this adapter, and both label sets are fixed, so
      // every route × status series seeds: the runbook's Transcription row watches
      // {route="segments"} rise, and a series born at 1 would hide the first refusal (#513).
      for (const route of ["audio", "segments", "outbox", "speech"] as const) {
        for (const status of [...COMPANION_STATUSES, "other"]) {
          this.companionRejections.seed({ route, status });
        }
      }
      return;
    }
    this.audioPacketsDropped.seed({});
    this.discordVoiceRejoins.seed({});
    // The runbook's Discord row pairs the rejoins above with the meetings they could not save,
    // and watches the denoiser fallback rise: both seed so the first event after a restart is
    // an increase(), not a new series (#513).
    this.discordVoiceFailures.seed({});
    this.denoiserFallbacks.seed({});
    this.egressUdpRelayLosses.seed({ reason: "lost" });
    this.egressUdpRelayLosses.seed({ reason: "setup_failed" });
    this.sayDeliveryFailures.seed({ reason: "synthesize_skip" });
    this.sayDeliveryFailures.seed({ reason: "playback_error" });
  }

  /**
   * Every registered adapter's connectivity, probed the same way as the `quorum_adapter_connected`
   * series: read at call time, and an adapter whose probe throws counts as disconnected. Names come
   * from the fixed `AdapterName` set, never from caller input.
   */
  adapterStatus(): { name: AdapterName; connected: boolean }[] {
    return [...this.adapters].map(([name, connected]) => {
      let up: boolean;
      try {
        up = connected();
      } catch {
        up = false;
      }
      return { name, connected: up };
    });
  }

  /** Registers the meeting registry, read on every scrape for quorum_meetings. */
  meetings(provider: () => readonly Meeting[]): void {
    this.meetingsProvider = provider;
  }

  /**
   * Registers the scheduler's pending count, read on every scrape for quorum_schedules_pending.
   * app.ts wires the provider unconditionally, so the gauge always exports — 0 when the
   * scheduler holds no schedules — and only a missing or throwing provider leaves the series out.
   */
  schedules(provider: () => number): void {
    this.schedulesProvider = provider;
  }

  /**
   * Seeds both scheduled-join outcomes at 0, called when the scheduler first arms a schedule: a
   * series born at 1 has no earlier sample, so an increase() would miss the first failed join
   * (#409). Idempotent, so every arm may call it; a process with no schedule ever armed exports
   * no series (the adapter convention from #313/#265).
   */
  scheduleArmed(): void {
    this.scheduledJoins.seed({ outcome: "fired" });
    this.scheduledJoins.seed({ outcome: "failed" });
  }

  /** A scheduled join's outcome at fire time; the schedule id stays in the logs, not here. */
  scheduledJoin(outcome: ScheduledJoinOutcome): void {
    this.scheduledJoins.inc({ outcome });
  }

  render(): string {
    const memory = process.memoryUsage();
    const lines = [
      "# HELP quorum_process_start_time_seconds Unix seconds when this process started; a jump between scrapes means quorum restarted and every counter reset with it.",
      "# TYPE quorum_process_start_time_seconds gauge",
      `quorum_process_start_time_seconds ${this.startedAtSec}`,
      "# HELP quorum_build_info Build and contract version of this process, fixed at 1; the same values GET /healthz reports.",
      "# TYPE quorum_build_info gauge",
      `quorum_build_info${renderLabels({ version: VERSION, contract: CONTRACT_VERSION })} 1`,
      "# HELP quorum_process_resident_memory_bytes Resident set size of this process, read at scrape time.",
      "# TYPE quorum_process_resident_memory_bytes gauge",
      `quorum_process_resident_memory_bytes ${memory.rss}`,
      "# HELP quorum_process_heap_used_bytes V8 heap in use, read at scrape time; audio buffers and WebAssembly memory live outside it.",
      "# TYPE quorum_process_heap_used_bytes gauge",
      `quorum_process_heap_used_bytes ${memory.heapUsed}`,
      "# HELP quorum_event_loop_lag_seconds Mean event-loop delay over the last completed 60 s window (since start during the first).",
      "# TYPE quorum_event_loop_lag_seconds gauge",
      `quorum_event_loop_lag_seconds ${this.eventLoopLag.seconds()}`,
      ...this.toolCalls.render(),
      ...this.toolDuration.render(),
      ...this.upstreamRequests.render(),
      ...this.upstreamDuration.render(),
      ...this.segmentsDropped.render(),
      ...this.audioPacketsDropped.render(),
      ...this.denoiserFallbacks.render(),
      ...this.companionRejections.render(),
      ...this.unauthorizedRequests.render(),
      ...this.httpClientErrors.render(),
      ...this.sayDeliveryFailures.render(),
      ...this.sayTones.render(),
      ...this.chatLines.render(),
      ...this.discordVoiceRejoins.render(),
      ...this.egressUdpRelayLosses.render(),
      ...this.egressTunnelFailures.render(),
      ...this.discordVoiceFailures.render(),
      ...this.outboxEvictions.render(),
      ...this.companionVadDrops.render(),
      ...this.companionWatchdogFires.render(),
      ...this.mcpRejections.render(),
      ...this.eventsRejections.render(),
      ...this.sseClients.render(),
      ...this.sseEventsSent.render(),
      ...this.sseStalledDisconnects.render(),
      ...this.vexaWsEvents.render(),
      ...this.vexaResyncFailures.render(),
      ...this.scheduledJoins.render(),
      "# HELP quorum_adapter_connected 1 when the adapter can serve meetings, 0 when it cannot.",
      "# TYPE quorum_adapter_connected gauge",
    ];
    for (const { name: adapter, connected: up } of this.adapterStatus()) {
      lines.push(`quorum_adapter_connected${renderLabels({ adapter })} ${up ? 1 : 0}`);
    }
    lines.push(
      "# HELP quorum_meetings Meetings quorum is tracking right now, by state and platform.",
      "# TYPE quorum_meetings gauge",
    );
    const meetings = new Map<string, { labels: Labels; value: number }>();
    if (this.meetingsProvider) {
      let tracked: readonly Meeting[] = [];
      try {
        tracked = this.meetingsProvider();
      } catch {
        // A provider that fails leaves the gauge empty rather than breaking the scrape.
      }
      for (const m of tracked) {
        const labels = { state: m.state, platform: m.platform };
        const k = keyOf(labels);
        const s = meetings.get(k);
        if (s) {
          s.value += 1;
        } else {
          meetings.set(k, { labels, value: 1 });
        }
      }
    }
    for (const { labels, value } of meetings.values()) {
      lines.push(`quorum_meetings${renderLabels(labels)} ${value}`);
    }
    lines.push(
      "# HELP quorum_schedules_pending Scheduled joins pending right now, read from the scheduler at scrape time; an abrupt drop to 0 is a restart that dropped them (the caller must re-arm).",
      "# TYPE quorum_schedules_pending gauge",
    );
    if (this.schedulesProvider) {
      try {
        lines.push(`quorum_schedules_pending ${this.schedulesProvider()}`);
      } catch {
        // A provider that fails leaves the gauge empty rather than breaking the scrape.
      }
    }
    return lines.join("\n") + "\n";
  }
}

/**
 * Runs one upstream request and records its duration. It counts as `ok` when `fn` resolves and as
 * `error` when it throws (the error is rethrown unchanged). Without `metrics` it just runs `fn`.
 */
export async function timedUpstream<T>(
  metrics: Metrics | undefined,
  service: UpstreamService,
  fn: () => Promise<T>,
): Promise<T> {
  if (!metrics) {
    return fn();
  }
  const started = performance.now();
  let outcome: Outcome = "error";
  try {
    const result = await fn();
    outcome = "ok";
    return result;
  } finally {
    metrics.upstream(service, outcome, performance.now() - started);
  }
}
