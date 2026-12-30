import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TtsClient } from "../src/tts.js";
import { Transcriber } from "../src/transcribe.js";
import { TOOLS, boundedToolName } from "../src/mcp.js";
import { CONTRACT_VERSION, VERSION } from "../src/version.js";
import { DURATION_BUCKETS, LAG_WINDOW_MS, Metrics, timedUpstream } from "../src/metrics.js";
import { Meeting } from "../src/meeting.js";
import { VexaClient } from "../src/vexa/client.js";
import { TOKEN, startHarness, type Harness } from "./helpers/harness.js";

function reply(status: number, body: string): typeof fetch {
  return (async () => new Response(body, { status })) as typeof fetch;
}

const unreachable = (async () => {
  throw new TypeError("fetch failed");
}) as unknown as typeof fetch;

describe("Metrics", () => {
  it("renders counters, histograms and adapter gauges in Prometheus text", () => {
    const m = new Metrics();
    m.toolCall("say", "ok", 120);
    m.toolCall("say", "ok", 30);
    m.toolCall("say", "error", 7000);
    m.adapter("discord", () => true);
    m.adapter("vexa", () => false);
    const text = m.render();
    expect(text).toContain("# TYPE quorum_tool_calls_total counter");
    expect(text).toContain('quorum_tool_calls_total{tool="say",outcome="ok"} 2');
    expect(text).toContain('quorum_tool_calls_total{tool="say",outcome="error"} 1');
    expect(text).toContain("# TYPE quorum_tool_call_duration_seconds histogram");
    // 0.03 s and 0.12 s fall in the 0.05 and 0.25 buckets and above; 7 s only from le=10.
    expect(text).toContain('quorum_tool_call_duration_seconds_bucket{tool="say",le="0.025"} 0');
    expect(text).toContain('quorum_tool_call_duration_seconds_bucket{tool="say",le="0.05"} 1');
    expect(text).toContain('quorum_tool_call_duration_seconds_bucket{tool="say",le="5"} 2');
    expect(text).toContain('quorum_tool_call_duration_seconds_bucket{tool="say",le="10"} 3');
    expect(text).toContain('quorum_tool_call_duration_seconds_bucket{tool="say",le="+Inf"} 3');
    expect(text).toContain('quorum_tool_call_duration_seconds_count{tool="say"} 3');
    expect(text).toContain('quorum_tool_call_duration_seconds_sum{tool="say"} 7.15');
    expect(text).toContain('quorum_adapter_connected{adapter="discord"} 1');
    expect(text).toContain('quorum_adapter_connected{adapter="vexa"} 0');
    expect(text.endsWith("\n")).toBe(true);
    expect(DURATION_BUCKETS.length).toBeGreaterThan(0);
  });

  it("counts dropped transcript segments per transcribing adapter", () => {
    const m = new Metrics();
    m.segmentDropped("discord");
    m.segmentDropped("discord");
    m.segmentDropped("companion");
    const text = m.render();
    expect(text).toContain("# TYPE quorum_transcript_segments_dropped_total counter");
    expect(text).toContain('quorum_transcript_segments_dropped_total{adapter="discord"} 2');
    expect(text).toContain('quorum_transcript_segments_dropped_total{adapter="companion"} 1');
  });

  it("counts rejected companion requests by route and a bounded status", () => {
    const m = new Metrics();
    m.companionRejected("segments", 400);
    m.companionRejected("segments", 400);
    m.companionRejected("audio", 409);
    m.companionRejected("speech", 418);
    const text = m.render();
    expect(text).toContain("# TYPE quorum_companion_requests_rejected_total counter");
    expect(text).toContain(
      'quorum_companion_requests_rejected_total{route="segments",status="400"} 2',
    );
    expect(text).toContain(
      'quorum_companion_requests_rejected_total{route="audio",status="409"} 1',
    );
    // A status outside the routes' fixed set cannot add a series of its own.
    expect(text).toContain(
      'quorum_companion_requests_rejected_total{route="speech",status="other"} 1',
    );
    expect(text).not.toContain('status="418"');
  });

  it("counts unauthorized requests in one label-free series, seeded at 0 from start", () => {
    const m = new Metrics();
    // Seeded in the constructor like the client errors: auth runs on the listener, before any
    // route or adapter, so a scraper's increase() must see the first refusal after a restart.
    expect(m.render()).toContain("quorum_http_unauthorized_total 0");
    m.httpUnauthorized();
    m.httpUnauthorized();
    m.httpUnauthorized();
    const text = m.render();
    expect(text).toContain("# TYPE quorum_http_unauthorized_total counter");
    expect(text).toContain("quorum_http_unauthorized_total 3");
    // No route label: a client failing auth on every path is one number, not one per path.
    expect(text).not.toContain("quorum_http_unauthorized_total{");
  });

  it("counts pre-parse client errors in one label-free series, seeded at 0 from start", () => {
    const m = new Metrics();
    // Seeded in the constructor like the stalled-consumer drops: the listener needs no adapter,
    // so a scraper's increase() must see the first refusal after a restart, not a new series.
    expect(m.render()).toContain("quorum_http_client_errors_total 0");
    m.httpClientError();
    m.httpClientError();
    const text = m.render();
    expect(text).toContain("# TYPE quorum_http_client_errors_total counter");
    expect(text).toContain("quorum_http_client_errors_total 2");
    // No code or remote label: the parser's error codes are an open set, so only the warn line
    // names one, keeping the cardinality rules the file header states.
    expect(text).not.toContain("quorum_http_client_errors_total{");
  });

  it("counts say delivery failures by reason", () => {
    const m = new Metrics();
    m.sayDeliveryFailed("synthesize_skip");
    m.sayDeliveryFailed("synthesize_skip");
    m.sayDeliveryFailed("playback_error");
    const text = m.render();
    expect(text).toContain("# TYPE quorum_say_delivery_failures_total counter");
    expect(text).toContain('quorum_say_delivery_failures_total{reason="synthesize_skip"} 2');
    expect(text).toContain('quorum_say_delivery_failures_total{reason="playback_error"} 1');
  });

  it("counts evicted companion outbox lines in one label-free series", () => {
    const m = new Metrics();
    m.companionOutboxEvicted();
    m.companionOutboxEvicted();
    const text = m.render();
    expect(text).toContain("# TYPE quorum_companion_outbox_lines_evicted_total counter");
    expect(text).toContain("quorum_companion_outbox_lines_evicted_total 2");
    // No meeting or route label: an outbox overflow is one number, not one per meeting.
    expect(text).not.toContain("quorum_companion_outbox_lines_evicted_total{");
    expect(text).toContain("# TYPE quorum_companion_vad_dropped_total counter");
    expect(text).not.toContain("quorum_companion_vad_dropped_total{");
    // Seeded at 0 when the companion adapter registers, so an increase() counts the first
    // eviction after a restart: the runbook's Chat delivery row and quorum's own watcher
    // alert on this counter (#540).
    const seeded = new Metrics();
    seeded.adapter("companion", () => true);
    expect(seeded.render()).toContain("quorum_companion_outbox_lines_evicted_total 0");
  });

  it("renders the process start time and build info as constant series", () => {
    const before = Math.floor(Date.now() / 1000);
    const m = new Metrics();
    const after = Math.floor(Date.now() / 1000);
    const text = m.render();
    expect(text).toContain("# TYPE quorum_process_start_time_seconds gauge");
    const start = text.match(/^quorum_process_start_time_seconds (\d+)$/m);
    expect(start).not.toBeNull();
    expect(Number(start?.[1])).toBeGreaterThanOrEqual(before);
    expect(Number(start?.[1])).toBeLessThanOrEqual(after);
    // A second instance starts later: the gauge follows the process, not the module.
    const again = new Metrics().render().match(/^quorum_process_start_time_seconds (\d+)$/m);
    expect(Number(again?.[1])).toBeGreaterThanOrEqual(Number(start?.[1]));
    expect(text).toContain("# TYPE quorum_build_info gauge");
    expect(text).toContain(
      `quorum_build_info{version="${VERSION}",contract="${CONTRACT_VERSION}"} 1`,
    );
  });

  it("renders memory gauges and event-loop lag averaged over the last window only", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    try {
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const m = new Metrics();
      const read = (name: string) =>
        Number(m.render().match(new RegExp(`^${name} (\\S+)$`, "m"))?.[1]);
      const lag = () => read("quorum_event_loop_lag_seconds");
      expect(read("quorum_process_resident_memory_bytes")).toBeGreaterThan(0);
      expect(read("quorum_process_heap_used_bytes")).toBeGreaterThan(0);
      // Nothing sampled yet reads 0, not NaN.
      expect(lag()).toBe(0);

      await sleep(30);
      const until = performance.now() + 300;
      while (performance.now() < until); // stall the loop
      await sleep(30);
      expect(lag()).toBeGreaterThan(0.02);
      vi.advanceTimersByTime(LAG_WINDOW_MS);
      expect(lag()).toBeGreaterThan(0.02);

      // The stall drops out with its window, and an idle loop reads under the 10 ms the
      // histogram samples at (the raw mean includes that interval).
      await expect
        .poll(
          async () => {
            await sleep(100);
            vi.advanceTimersByTime(LAG_WINDOW_MS);
            return lag();
          },
          { timeout: 5_000 },
        )
        .toBeLessThan(0.009);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts undecodable packets and denoiser fallbacks in label-free series", () => {
    const m = new Metrics();
    m.audioPacketDropped();
    m.audioPacketDropped();
    m.denoiserFallback();
    const text = m.render();
    expect(text).toContain("# TYPE quorum_audio_packets_dropped_total counter");
    expect(text).toContain("quorum_audio_packets_dropped_total 2");
    // No speaker label: one number per loss kind, not one per speaker.
    expect(text).not.toContain("quorum_audio_packets_dropped_total{");
    expect(text).toContain("# TYPE quorum_audio_denoiser_fallback_total counter");
    expect(text).toContain("quorum_audio_denoiser_fallback_total 1");
    expect(text).not.toContain("quorum_audio_denoiser_fallback_total{");
  });

  it("counts rejected /mcp requests by a bounded status, seeded at 0", () => {
    const m = new Metrics();
    // /mcp exists on every listener, so every status is exported at 0 from construction, like
    // the /events rejections: a scraper's increase() sees the first refusal, not a new series.
    const before = m.render();
    expect(before).toContain('quorum_mcp_requests_rejected_total{status="405"} 0');
    expect(before).toContain('quorum_mcp_requests_rejected_total{status="400"} 0');
    expect(before).toContain('quorum_mcp_requests_rejected_total{status="413"} 0');
    expect(before).toContain('quorum_mcp_requests_rejected_total{status="other"} 0');
    m.mcpRejected(405);
    m.mcpRejected(405);
    m.mcpRejected(413);
    m.mcpRejected(400);
    m.mcpRejected(500);
    const text = m.render();
    expect(text).toContain("# TYPE quorum_mcp_requests_rejected_total counter");
    expect(text).toContain('quorum_mcp_requests_rejected_total{status="405"} 2');
    expect(text).toContain('quorum_mcp_requests_rejected_total{status="413"} 1');
    expect(text).toContain('quorum_mcp_requests_rejected_total{status="400"} 1');
    // A status outside the fixed set cannot add a series of its own.
    expect(text).toContain('quorum_mcp_requests_rejected_total{status="other"} 1');
    expect(text).not.toContain('status="500"');
  });

  it("counts rejected /events subscriptions by a bounded status, seeded at 0", () => {
    const m = new Metrics();
    // /events exists on every listener, so every status is exported at 0 from construction
    // (#409): a scraper's increase() sees the first refusal rather than missing it.
    const before = m.render();
    expect(before).toContain("# TYPE quorum_http_events_rejected_total counter");
    expect(before).toContain('quorum_http_events_rejected_total{status="405"} 0');
    expect(before).toContain('quorum_http_events_rejected_total{status="400"} 0');
    expect(before).toContain('quorum_http_events_rejected_total{status="404"} 0');
    expect(before).toContain('quorum_http_events_rejected_total{status="other"} 0');
    m.eventsRejected(405);
    m.eventsRejected(405);
    m.eventsRejected(400);
    m.eventsRejected(404);
    m.eventsRejected(500);
    const text = m.render();
    expect(text).toContain('quorum_http_events_rejected_total{status="405"} 2');
    expect(text).toContain('quorum_http_events_rejected_total{status="400"} 1');
    expect(text).toContain('quorum_http_events_rejected_total{status="404"} 1');
    // A status outside the fixed set cannot add a series of its own.
    expect(text).toContain('quorum_http_events_rejected_total{status="other"} 1');
    expect(text).not.toContain('quorum_http_events_rejected_total{status="500"');
  });

  it("counts Vexa websocket lifecycle events from the fixed event set", () => {
    const m = new Metrics();
    m.vexaWsEvent("reconnect");
    m.vexaWsEvent("reconnect");
    m.vexaWsEvent("dropped_frame");
    m.vexaWsEvent("pong_timeout");
    m.vexaWsEvent("error");
    const text = m.render();
    expect(text).toContain("# TYPE quorum_vexa_ws_events_total counter");
    expect(text).toContain('quorum_vexa_ws_events_total{event="reconnect"} 2');
    expect(text).toContain('quorum_vexa_ws_events_total{event="dropped_frame"} 1');
    expect(text).toContain('quorum_vexa_ws_events_total{event="pong_timeout"} 1');
    expect(text).toContain('quorum_vexa_ws_events_total{event="error"} 1');
  });

  it("counts Vexa reconnect resyncs that gave up, label-free", () => {
    const m = new Metrics();
    m.adapter("vexa", () => true);
    expect(m.render()).toContain("\nquorum_vexa_resync_failures_total 0\n");
    m.vexaResyncFailed();
    m.vexaResyncFailed();
    const text = m.render();
    expect(text).toContain("# TYPE quorum_vexa_resync_failures_total counter");
    expect(text).toContain("\nquorum_vexa_resync_failures_total 2\n");
    expect(text).not.toContain("quorum_vexa_resync_failures_total{");
  });

  it("counts VAD-dropped companion utterances by channel", () => {
    const m = new Metrics();
    m.companionVadDropped("call");
    m.companionVadDropped("mic");
    m.companionVadDropped("mic");
    const text = m.render();
    expect(text).toContain("# TYPE quorum_companion_vad_dropped_total counter");
    expect(text).toContain('quorum_companion_vad_dropped_total{channel="call"} 1');
    expect(text).toContain('quorum_companion_vad_dropped_total{channel="mic"} 2');
  });

  it("counts companion watchdog fires without labels, seeded at 0 with the adapter", () => {
    const m = new Metrics();
    m.companionWatchdogFired();
    const text = m.render();
    expect(text).toContain("# TYPE quorum_companion_watchdog_fires_total counter");
    expect(text).toContain("quorum_companion_watchdog_fires_total 1");
    // A label naming the meeting would be unbounded, so the series carries no labels at all.
    expect(text).not.toContain("quorum_companion_watchdog_fires_total{");
    // Seeded at 0 when the companion adapter registers, so an increase() counts the first fire.
    const seeded = new Metrics();
    seeded.adapter("companion", () => true);
    expect(seeded.render()).toContain("quorum_companion_watchdog_fires_total 0");
  });

  it("renders a family header even with no series yet", () => {
    const text = new Metrics().render();
    expect(text).toContain("# TYPE quorum_upstream_requests_total counter");
    expect(text).toContain("# TYPE quorum_adapter_connected gauge");
    expect(text).not.toContain("quorum_adapter_connected{");
    expect(text).toContain("# TYPE quorum_transcript_segments_dropped_total counter");
    expect(text).not.toContain("quorum_transcript_segments_dropped_total{");
    expect(text).toContain("# TYPE quorum_say_delivery_failures_total counter");
    expect(text).not.toContain("quorum_say_delivery_failures_total{");
    expect(text).toContain("# TYPE quorum_meetings gauge");
    expect(text).not.toContain("quorum_meetings{");
    expect(text).toContain("# TYPE quorum_companion_outbox_lines_evicted_total counter");
    expect(text).not.toContain("quorum_companion_outbox_lines_evicted_total{");
    expect(text).toContain("# TYPE quorum_audio_packets_dropped_total counter");
    expect(text).toContain("# TYPE quorum_audio_denoiser_fallback_total counter");
    expect(text).toContain("# TYPE quorum_sse_clients gauge");
    // Seeded at 0 so "no consumer attached" reads 0, not a missing series.
    expect(text).toContain('quorum_sse_clients{scope="meeting"} 0');
    expect(text).toContain('quorum_sse_clients{scope="all"} 0');
    expect(text).toContain("# TYPE quorum_sse_events_sent_total counter");
    expect(text).not.toContain("quorum_sse_events_sent_total{");
    expect(text).toContain("# TYPE quorum_sse_stalled_disconnects_total counter");
    // Seeded at 0 so a scraper's increase() counts the first drop after a restart.
    expect(text).toContain("quorum_sse_stalled_disconnects_total 0");
    expect(text).not.toContain("quorum_sse_stalled_disconnects_total{");
    expect(text).toContain("# TYPE quorum_vexa_ws_events_total counter");
    expect(text).not.toContain("quorum_vexa_ws_events_total{");
    expect(text).toContain("# TYPE quorum_scheduled_joins_total counter");
    // No schedule ever armed: no series, like an adapter that is not configured.
    expect(text).not.toContain("quorum_scheduled_joins_total{");
    expect(text).toContain("# TYPE quorum_schedules_pending gauge");
    expect(text).not.toMatch(/^quorum_schedules_pending /m);
  });

  it("counts connected SSE clients by scope and the events written to them", () => {
    const m = new Metrics();
    m.sseClientConnected("all");
    m.sseClientConnected("all");
    m.sseClientConnected("meeting");
    m.sseEventSent();
    m.sseEventSent();
    m.sseEventSent();
    let text = m.render();
    expect(text).toContain("# TYPE quorum_sse_clients gauge");
    expect(text).toContain('quorum_sse_clients{scope="all"} 2');
    expect(text).toContain('quorum_sse_clients{scope="meeting"} 1');
    expect(text).toContain("quorum_sse_events_sent_total 3");
    // No labels on the events counter: delivery volume is one number, not one per scope.
    expect(text).not.toContain("quorum_sse_events_sent_total{");
    // A disconnect brings the gauge back down; the series stays so a scrape reads 0, not
    // a missing series an operator could mistake for "never configured".
    m.sseClientDisconnected("all");
    m.sseClientDisconnected("all");
    text = m.render();
    expect(text).toContain('quorum_sse_clients{scope="all"} 0');
    expect(text).toContain('quorum_sse_clients{scope="meeting"} 1');
  });

  it("counts streams dropped because their consumer stopped reading, without labels", () => {
    const m = new Metrics();
    m.sseStalledDisconnect();
    m.sseStalledDisconnect();
    const text = m.render();
    expect(text).toContain("quorum_sse_stalled_disconnects_total 2");
    // Label-free like the Discord voice counters: a per-scope or per-consumer label would
    // invite unbounded cardinality.
    expect(text).not.toContain("quorum_sse_stalled_disconnects_total{");
  });

  it("counts watchdog voice rejoins and audio-loss failures without labels", () => {
    const m = new Metrics();
    m.discordVoiceRejoin();
    m.discordVoiceRejoin();
    m.discordVoiceFailure();
    const text = m.render();
    expect(text).toContain("# TYPE quorum_discord_voice_rejoins_total counter");
    expect(text).toContain("quorum_discord_voice_rejoins_total 2");
    expect(text).toContain("# TYPE quorum_discord_voice_failures_total counter");
    expect(text).toContain("quorum_discord_voice_failures_total 1");
    // A per-guild or per-channel label would be unbounded, so the series carry no labels at all.
    expect(text).not.toContain("quorum_discord_voice_rejoins_total{");
    expect(text).not.toContain("quorum_discord_voice_failures_total{");
  });

  it("counts lost egress UDP relays by reason", () => {
    const m = new Metrics();
    m.egressUdpRelayLost("lost");
    m.egressUdpRelayLost("lost");
    m.egressUdpRelayLost("setup_failed");
    const text = m.render();
    expect(text).toContain("# TYPE quorum_egress_udp_relay_losses_total counter");
    expect(text).toContain('quorum_egress_udp_relay_losses_total{reason="lost"} 2');
    expect(text).toContain('quorum_egress_udp_relay_losses_total{reason="setup_failed"} 1');
    // The only label is the fixed reason set: no guild, channel or error string. A family
    // aggregates per label set, so the two "lost" events are one series at 2, and only these
    // two series exist: a third would mean a label beyond the fixed reason set.
    const series = [
      ...text.matchAll(/^quorum_egress_udp_relay_losses_total(\{[^}]*\}) \d+$/gm),
    ].map((m) => m[1] ?? "");
    expect(series.sort()).toEqual(['{reason="lost"}', '{reason="setup_failed"}']);
  });

  it("counts meetings by state and platform, read from the registry at scrape time", () => {
    const m = new Metrics();
    const tracked = [
      new Meeting({ platform: "zoom", bufferSize: 5, state: "live" }),
      new Meeting({ platform: "zoom", bufferSize: 5, state: "live" }),
      new Meeting({ platform: "discord", bufferSize: 5, state: "failed" }),
      new Meeting({ platform: "companion", bufferSize: 5, state: "ended" }),
    ];
    m.meetings(() => tracked);
    let text = m.render();
    expect(text).toContain("# TYPE quorum_meetings gauge");
    expect(text).toContain('quorum_meetings{state="live",platform="zoom"} 2');
    expect(text).toContain('quorum_meetings{state="failed",platform="discord"} 1');
    expect(text).toContain('quorum_meetings{state="ended",platform="companion"} 1');
    // The gauge follows the registry on every scrape rather than counting events.
    tracked[0]?.setState("ended", "left");
    text = m.render();
    expect(text).toContain('quorum_meetings{state="live",platform="zoom"} 1');
    expect(text).toContain('quorum_meetings{state="ended",platform="zoom"} 1');
  });

  it("treats a throwing meetings provider as an empty gauge", () => {
    const m = new Metrics();
    m.meetings(() => {
      throw new Error("boom");
    });
    const text = m.render();
    expect(text).toContain("# TYPE quorum_meetings gauge");
    expect(text).not.toContain("quorum_meetings{");
  });

  it("counts scheduled joins by outcome, both series seeded at 0 when the first is armed", () => {
    const m = new Metrics();
    m.scheduleArmed();
    let text = m.render();
    expect(text).toContain("# TYPE quorum_scheduled_joins_total counter");
    expect(text).toContain('quorum_scheduled_joins_total{outcome="fired"} 0');
    expect(text).toContain('quorum_scheduled_joins_total{outcome="failed"} 0');
    m.scheduledJoin("fired");
    m.scheduledJoin("failed");
    m.scheduledJoin("failed");
    text = m.render();
    expect(text).toContain('quorum_scheduled_joins_total{outcome="fired"} 1');
    expect(text).toContain('quorum_scheduled_joins_total{outcome="failed"} 2');
    // Arming again seeds nothing new: the outcome label set is fixed at two series.
    m.scheduleArmed();
    const joins = (t: string) =>
      t.split("\n").filter((line) => line.startsWith("quorum_scheduled_joins_total"));
    expect(joins(m.render())).toEqual(joins(text));
  });

  it("reads the pending-schedules gauge from the scheduler at scrape time", () => {
    const m = new Metrics();
    let pending = 2;
    m.schedules(() => pending);
    let text = m.render();
    expect(text).toContain("# TYPE quorum_schedules_pending gauge");
    expect(text).toContain("quorum_schedules_pending 2");
    pending = 0; // a restart drops every schedule: the gauge follows on the next scrape
    text = m.render();
    expect(text).toContain("quorum_schedules_pending 0");
    m.schedules(() => {
      throw new Error("boom");
    });
    text = m.render();
    expect(text).toContain("# TYPE quorum_schedules_pending gauge");
    expect(text).not.toMatch(/^quorum_schedules_pending /m);
  });

  it("escapes label values and treats a throwing adapter probe as down", () => {
    const m = new Metrics();
    m.toolCall('a"b\\c\nd', "ok", 1);
    m.adapter("companion", () => {
      throw new Error("boom");
    });
    const text = m.render();
    expect(text).toContain('tool="a\\"b\\\\c\\nd"');
    expect(text).toContain('quorum_adapter_connected{adapter="companion"} 0');
  });

  it("reports adapter connectivity for /readyz, reading probes at call time", () => {
    const m = new Metrics();
    let vexaUp = false;
    m.adapter("vexa", () => vexaUp);
    m.adapter("companion", () => {
      throw new Error("boom");
    });
    expect(m.adapterStatus()).toEqual([
      { name: "vexa", connected: false },
      { name: "companion", connected: false },
    ]);
    vexaUp = true;
    expect(m.adapterStatus()).toEqual([
      { name: "vexa", connected: true },
      { name: "companion", connected: false },
    ]);
  });

  it("reports no adapters, and so an empty readiness verdict, before any registration", () => {
    const m = new Metrics();
    expect(m.adapterStatus()).toEqual([]);
  });

  it("times an upstream call as ok or error, and rethrows", async () => {
    const m = new Metrics();
    await expect(timedUpstream(m, "tts", async () => 5)).resolves.toBe(5);
    await expect(
      timedUpstream(m, "tts", async () => {
        throw new Error("down");
      }),
    ).rejects.toThrow("down");
    await expect(timedUpstream(undefined, "tts", async () => 1)).resolves.toBe(1);
    const text = m.render();
    expect(text).toContain('quorum_upstream_requests_total{service="tts",outcome="ok"} 1');
    expect(text).toContain('quorum_upstream_requests_total{service="tts",outcome="error"} 1');
    expect(text).toContain('quorum_upstream_duration_seconds_count{service="tts"} 2');
  });
});

describe("upstream clients record metrics", () => {
  it("counts each transcription request, retries included", async () => {
    const m = new Metrics();
    const statuses = [503, 200];
    const t = new Transcriber({
      url: "http://stt",
      token: () => undefined,
      timeoutMs: 1000,
      metrics: m,
      sleep: async () => undefined,
      fetchImpl: (async () => {
        const status = statuses.shift() ?? 200;
        return new Response(JSON.stringify({ text: "hi" }), { status });
      }) as unknown as typeof fetch,
    });
    await expect(t.transcribe(Buffer.alloc(4))).resolves.toBe("hi");
    const text = m.render();
    expect(text).toContain(
      'quorum_upstream_requests_total{service="transcribe",outcome="error"} 1',
    );
    expect(text).toContain('quorum_upstream_requests_total{service="transcribe",outcome="ok"} 1');
  });

  it("counts an unreachable transcription service as an error", async () => {
    const m = new Metrics();
    const t = new Transcriber({
      url: "http://stt",
      token: () => undefined,
      timeoutMs: 100,
      metrics: m,
      retry: { maxAttempts: 1 },
      fetchImpl: unreachable,
    });
    await expect(t.transcribe(Buffer.alloc(4))).rejects.toMatchObject({ code: "upstream_error" });
    expect(m.render()).toContain(
      'quorum_upstream_requests_total{service="transcribe",outcome="error"} 1',
    );
  });

  it("counts TTS requests by outcome", async () => {
    const m = new Metrics();
    const opts = { url: "http://tts", token: () => undefined, timeoutMs: 100, metrics: m };
    await new TtsClient({ ...opts, fetchImpl: reply(200, "pcm") }).synthesize("x", "v");
    await expect(
      new TtsClient({ ...opts, fetchImpl: reply(500, "") }).synthesize("x", "v"),
    ).rejects.toMatchObject({ code: "upstream_error" });
    const text = m.render();
    expect(text).toContain('quorum_upstream_requests_total{service="tts",outcome="ok"} 1');
    expect(text).toContain('quorum_upstream_requests_total{service="tts",outcome="error"} 1');
  });

  it("counts Vexa requests by outcome without putting paths in labels", async () => {
    const m = new Metrics();
    const make = (f: typeof fetch): VexaClient =>
      new VexaClient({
        baseUrl: "http://vexa",
        apiKey: () => "k",
        timeoutMs: 100,
        metrics: m,
        fetchImpl: f,
      });
    await make(reply(200, "{}")).request("GET", "/bots/zoom/123456789");
    await expect(make(reply(404, "{}")).request("GET", "/bots/zoom/123456789")).rejects.toThrow();
    await expect(make(unreachable).request("GET", "/bots")).rejects.toThrow();
    const text = m.render();
    expect(text).toContain('quorum_upstream_requests_total{service="vexa",outcome="ok"} 1');
    expect(text).toContain('quorum_upstream_requests_total{service="vexa",outcome="error"} 2');
    expect(text).not.toContain("123456789");
  });
});

describe("GET /metrics", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness({});
  });
  afterEach(() => h.close());

  const scrape = (auth: string | undefined): Promise<Response> =>
    fetch(h.q.url + "/metrics", auth ? { headers: { Authorization: auth } } : {});

  it("rejects a missing or wrong bearer token", async () => {
    const missing = await scrape(undefined);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");
    expect((await scrape("Bearer wrong")).status).toBe(401);
  });

  it("counts every refused bearer in quorum_http_unauthorized_total", async () => {
    expect((await scrape(undefined)).status).toBe(401);
    expect((await scrape("Bearer wrong")).status).toBe(401);
    expect((await scrape(`Bearer ${TOKEN}`)).status).toBe(200);
    const text = await (await scrape(`Bearer ${TOKEN}`)).text();
    expect(text).toContain("quorum_http_unauthorized_total 2");
  });

  it("counts /mcp requests refused at the transport layer, which never become tool calls", async () => {
    const auth = { Authorization: `Bearer ${TOKEN}` };
    // The harness's own MCP client opens a standalone GET /mcp stream, which quorum answers 405,
    // so the series already has a count before this test sends anything: assert on the delta.
    const count = (text: string, status: string): number => {
      const m = new RegExp(
        `quorum_mcp_requests_rejected_total\\{status="${status}"\\} (\\d+)`,
      ).exec(text);
      return m ? Number(m[1]) : 0;
    };
    const before = await (await scrape(`Bearer ${TOKEN}`)).text();
    // A non-POST, a body past the default 1 MiB limit, and unparseable JSON: each is
    // answered inline and none reaches CallToolRequestSchema, so no tool counter moves.
    const wrongMethod = await fetch(h.q.url + "/mcp", { method: "GET", headers: auth });
    expect(wrongMethod.status).toBe(405);
    const tooLarge = await fetch(h.q.url + "/mcp", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: "x".repeat(2 * 1024 * 1024),
    });
    expect(tooLarge.status).toBe(413);
    const unparseable = await fetch(h.q.url + "/mcp", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(unparseable.status).toBe(400);
    const text = await (await scrape(`Bearer ${TOKEN}`)).text();
    expect(count(text, "405") - count(before, "405")).toBe(1);
    expect(count(text, "413") - count(before, "413")).toBe(1);
    expect(count(text, "400") - count(before, "400")).toBe(1);
    expect(text).not.toContain('tool="unknown"');
  });

  it("answers GET only", async () => {
    const res = await fetch(h.q.url + "/metrics", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  it("counts tool calls by contract tool and outcome", async () => {
    await h.call("meeting.status", { meeting_id: "nope" });
    await h.call("meeting.status", { meeting_id: "nope" });
    await h.call("not.a.tool");
    const res = await scrape(`Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toContain('quorum_tool_calls_total{tool="meeting.status",outcome="error"} 2');
    expect(text).toContain('quorum_tool_calls_total{tool="unknown",outcome="error"} 1');
    expect(text).toContain('quorum_tool_call_duration_seconds_count{tool="meeting.status"} 2');
    expect(text).not.toContain("not.a.tool");
    expect(text).not.toContain("nope");
  });

  it("keeps every tool label inside the contract tool list", async () => {
    await h.call("meeting.status", { meeting_id: "x" });
    await h.call("x".repeat(300));
    await h.call("../../etc/passwd");
    const text = await (await scrape(`Bearer ${TOKEN}`)).text();
    const allowed = new Set<string>([...TOOLS.map((t) => t.name), "unknown"]);
    const tools = [...text.matchAll(/\btool="([^"]*)"/g)].map((m) => m[1] as string);
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(allowed.has(tool)).toBe(true);
    }
    expect(boundedToolName("say")).toBe("say");
    expect(boundedToolName("anything else")).toBe("unknown");
  });

  it("reports adapter connectivity", async () => {
    // No QUORUM_TRANSCRIBE_URL and no QUORUM_COMPANION_TEXT_SEGMENTS: the companion is
    // not configured, so like vexa and discord its series is missing — a configuration
    // question, not a permanent 0 an operator would read as down.
    const text = await (await scrape(`Bearer ${TOKEN}`)).text();
    expect(text).not.toContain('adapter="companion"');
    expect(text).not.toContain('adapter="vexa"');
    expect(text).not.toContain('adapter="discord"');
  });

  it("counts the meetings the running quorum tracks, by state and platform", async () => {
    h.q.quorum.registry.add(new Meeting({ platform: "zoom", bufferSize: 5, state: "live" }));
    const pending = new Meeting({ platform: "discord", bufferSize: 5 });
    h.q.quorum.registry.add(pending);
    const text = await (await scrape(`Bearer ${TOKEN}`)).text();
    expect(text).toContain('quorum_meetings{state="live",platform="zoom"} 1');
    expect(text).toContain('quorum_meetings{state="requested",platform="discord"} 1');
    // The gauge reads the registry at scrape time, so a transition moves the count.
    pending.setState("joining");
    const after = await (await scrape(`Bearer ${TOKEN}`)).text();
    expect(after).toContain('quorum_meetings{state="joining",platform="discord"} 1');
    expect(after).not.toContain('quorum_meetings{state="requested"');
  });

  it("serves the process baseline: start time and build info", async () => {
    const text = await (await scrape(`Bearer ${TOKEN}`)).text();
    expect(text).toMatch(/^quorum_process_start_time_seconds \d+$/m);
    expect(text).toContain(
      `quorum_build_info{version="${VERSION}",contract="${CONTRACT_VERSION}"} 1`,
    );
  });
});

describe("GET /metrics with upstreams configured", () => {
  it("reports companion up with a transcription URL and vexa idle as connected", async () => {
    const h = await startHarness({
      QUORUM_TRANSCRIBE_URL: "http://127.0.0.1:9",
      QUORUM_VEXA_URL: "http://127.0.0.1:9",
    });
    try {
      const text = await (
        await fetch(h.q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).text();
      expect(text).toContain('quorum_adapter_connected{adapter="companion"} 1');
      expect(text).toContain('quorum_adapter_connected{adapter="vexa"} 1');
    } finally {
      await h.close();
    }
  });

  it("reports companion up in text-segment mode, which needs no transcription service", async () => {
    const h = await startHarness({ QUORUM_COMPANION_TEXT_SEGMENTS: "1" });
    try {
      const text = await (
        await fetch(h.q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).text();
      expect(text).toContain('quorum_adapter_connected{adapter="companion"} 1');
      expect(text).not.toContain('adapter="vexa"');
    } finally {
      await h.close();
    }
  });
});

describe("alerted counters before their first event", () => {
  const sample = (m: Metrics, series: string) => m.render().includes(`\n${series} 0\n`);

  it.each([
    [
      "vexa",
      [
        'quorum_upstream_requests_total{service="vexa",outcome="error"}',
        'quorum_chat_lines_total{platform="google_meet",delivery="unconfirmed"}',
        'quorum_chat_lines_total{platform="teams",delivery="unconfirmed"}',
        'quorum_chat_lines_total{platform="zoom",delivery="confirmed"}',
        'quorum_vexa_ws_events_total{event="reconnect"}',
        'quorum_vexa_ws_events_total{event="dropped_frame"}',
        'quorum_vexa_ws_events_total{event="pong_timeout"}',
        'quorum_vexa_ws_events_total{event="error"}',
        "quorum_vexa_resync_failures_total",
        'quorum_say_tones_total{platform="vexa",outcome="dropped"}',
      ],
    ],
    [
      "discord",
      [
        'quorum_upstream_requests_total{service="transcribe",outcome="error"}',
        'quorum_upstream_requests_total{service="tts",outcome="error"}',
        'quorum_transcript_segments_dropped_total{adapter="discord"}',
        'quorum_say_delivery_failures_total{reason="synthesize_skip"}',
        'quorum_say_delivery_failures_total{reason="playback_error"}',
        'quorum_chat_lines_total{platform="discord",delivery="confirmed"}',
        "quorum_discord_voice_rejoins_total",
        "quorum_discord_voice_failures_total",
        "quorum_audio_denoiser_fallback_total",
        'quorum_egress_udp_relay_losses_total{reason="lost"}',
        'quorum_egress_udp_relay_losses_total{reason="setup_failed"}',
        "quorum_audio_packets_dropped_total",
        'quorum_say_tones_total{platform="discord",outcome="dropped"}',
      ],
    ],
    [
      "companion",
      [
        'quorum_upstream_requests_total{service="transcribe",outcome="error"}',
        'quorum_transcript_segments_dropped_total{adapter="companion"}',
        'quorum_chat_lines_total{platform="companion",delivery="unconfirmed"}',
        'quorum_companion_vad_dropped_total{channel="call"}',
        'quorum_companion_vad_dropped_total{channel="mic"}',
        'quorum_companion_requests_rejected_total{route="segments",status="400"}',
        'quorum_companion_requests_rejected_total{route="segments",status="other"}',
        'quorum_companion_requests_rejected_total{route="audio",status="409"}',
        'quorum_say_tones_total{platform="companion",outcome="dropped"}',
      ],
    ],
  ] as const)("exports %s series at 0 once the adapter registers", (adapter, series) => {
    const m = new Metrics();
    for (const s of series) {
      expect(sample(m, s), s).toBe(false);
    }
    m.adapter(adapter, () => true);
    for (const s of series) {
      expect(sample(m, s), s).toBe(true);
    }
  });

  it("exports nothing for adapters that are not configured", () => {
    const m = new Metrics();
    m.adapter("vexa", () => true);
    const text = m.render();
    expect(text).not.toContain('adapter="companion"');
    expect(text).not.toContain("quorum_companion_vad_dropped_total{");
    expect(text).not.toContain("quorum_companion_requests_rejected_total{");
    expect(text).not.toContain("\nquorum_discord_voice_rejoins_total ");
    expect(text).not.toContain("\nquorum_discord_voice_failures_total ");
    expect(text).not.toContain("\nquorum_audio_denoiser_fallback_total ");
    expect(text).not.toContain("\nquorum_egress_tunnel_failures_total ");
  });

  it("exports no Vexa resync series without the Vexa adapter", () => {
    const m = new Metrics();
    m.adapter("discord", () => true);
    m.adapter("companion", () => true);
    expect(m.render()).not.toContain("\nquorum_vexa_resync_failures_total ");
  });

  it("seeds both outcomes of every contract tool at 0 from start", () => {
    const m = new Metrics();
    // A tool call needs no adapter either, and the runbook's Tool errors row watches
    // {outcome="error"} rise, so the first failed call after a restart must be an
    // increase(), not a new series (#513).
    for (const tool of TOOLS) {
      expect(sample(m, `quorum_tool_calls_total{tool="${tool.name}",outcome="ok"}`)).toBe(true);
      expect(sample(m, `quorum_tool_calls_total{tool="${tool.name}",outcome="error"}`)).toBe(true);
    }
    // A name outside the contract is bounded to "unknown", which stays unseeded: a client
    // calling outside the contract is not an outage the runbook's Tool errors row diagnoses.
    expect(m.render()).not.toContain('tool="unknown"');
  });
});
