import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALERT_WINDOW_MS,
  evaluateAlerts,
  parseExposition,
  UserImpactAlerts,
  type Sample,
  type Snapshot,
} from "../src/alerts.js";
import type { PlatformAdapter } from "../src/adapter.js";
import { createLogger } from "../src/log.js";
import { Metrics } from "../src/metrics.js";
import { startHarness, until } from "./helpers/harness.js";

const gauge = (adapter: string, value: number): Sample => ({
  name: "quorum_adapter_connected",
  labels: { adapter },
  value,
});
const request = (service: string, outcome: string, value: number): Sample => ({
  name: "quorum_upstream_requests_total",
  labels: { service, outcome },
  value,
});
const dropped = (adapter: string, value: number): Sample => ({
  name: "quorum_transcript_segments_dropped_total",
  labels: { adapter },
  value,
});
const sayFailure = (reason: string, value: number): Sample => ({
  name: "quorum_say_delivery_failures_total",
  labels: { reason },
  value,
});
const packets = (value: number): Sample => ({
  name: "quorum_audio_packets_dropped_total",
  labels: {},
  value,
});
const rejoin = (value: number): Sample => ({
  name: "quorum_discord_voice_rejoins_total",
  labels: {},
  value,
});
const relayLoss = (reason: string, value: number): Sample => ({
  name: "quorum_egress_udp_relay_losses_total",
  labels: { reason },
  value,
});
const scheduledJoin = (outcome: string, value: number): Sample => ({
  name: "quorum_scheduled_joins_total",
  labels: { outcome },
  value,
});
const snap = (t: number, samples: Sample[]): Snapshot => ({ t, samples });

describe("parseExposition", () => {
  it("parses labeled and label-free samples, skipping comments and non-samples", () => {
    const text = [
      "# HELP quorum_upstream_requests_total Requests to upstream services.",
      "# TYPE quorum_upstream_requests_total counter",
      'quorum_upstream_requests_total{service="tts",outcome="error"} 3',
      "quorum_http_unauthorized_total 2",
      'quorum_adapter_connected{adapter="vexa"} 1',
      'quorum_tool_call_duration_seconds_sum{tool="say"} 7.15',
      "",
      "not a sample",
      "quorum_process_start_seconds NaN",
    ].join("\n");
    expect(parseExposition(text)).toEqual([
      {
        name: "quorum_upstream_requests_total",
        labels: { service: "tts", outcome: "error" },
        value: 3,
      },
      { name: "quorum_http_unauthorized_total", labels: {}, value: 2 },
      { name: "quorum_adapter_connected", labels: { adapter: "vexa" }, value: 1 },
      {
        name: "quorum_tool_call_duration_seconds_sum",
        labels: { tool: "say" },
        value: 7.15,
      },
    ]);
  });

  it("keeps an escaped label value as written", () => {
    expect(parseExposition('quorum_tool_calls_total{tool="a\\"b",outcome="ok"} 1')).toEqual([
      { name: "quorum_tool_calls_total", labels: { tool: 'a\\"b', outcome: "ok" }, value: 1 },
    ]);
  });
});

describe("evaluateAlerts", () => {
  it("flags a disconnected adapter, not a connected one", () => {
    const firing = evaluateAlerts([
      snap(0, []),
      snap(30_000, [gauge("vexa", 0), gauge("companion", 1), gauge("discord", 1)]),
    ]);
    expect([...firing.keys()]).toEqual(["adapter:vexa"]);
    expect(firing.get("adapter:vexa")).toMatchObject({
      what: "adapter disconnected",
      fields: { adapter: "vexa", runbook: "runbooks/meeting-degraded.md#vexa" },
    });
  });

  it("evaluates the gauge from a single snapshot and waits for a baseline for the counters", () => {
    expect(evaluateAlerts([]).size).toBe(0);
    expect(
      evaluateAlerts([snap(0, [dropped("discord", 5), request("tts", "error", 9)])]).size,
    ).toBe(0);
  });

  it("fires per service strictly above a 20% upstream error ratio", () => {
    const firing = evaluateAlerts([
      snap(0, [
        request("tts", "ok", 7),
        request("transcribe", "ok", 9),
        request("vexa", "ok", 4),
        request("stt", "ok", 1),
      ]),
      snap(300_000, [
        request("tts", "ok", 14),
        request("tts", "error", 3), // 3 of 10 -> 0.3, fires
        request("transcribe", "ok", 9), // no traffic: no ratio to judge
        request("vexa", "ok", 8),
        request("vexa", "error", 1), // 1 of 5 -> exactly 0.2, stays quiet
        request("stt", "ok", 1),
      ]),
    ]);
    expect([...firing.keys()]).toEqual(["upstream:tts"]);
    expect(firing.get("upstream:tts")).toMatchObject({
      what: "upstream error ratio above 20%",
      fields: { service: "tts", ratio: 0.3, runbook: "runbooks/meeting-degraded.md#tts" },
    });
  });

  it("counts a series the baseline lacks from zero, and skips a reset counter", () => {
    const firing = evaluateAlerts([
      snap(0, [request("tts", "error", 5)]),
      snap(300_000, [
        request("tts", "error", 2), // below the baseline: a reset, not an increase
        request("vexa", "ok", 0),
        request("vexa", "error", 1), // absent in the baseline: 1 of 1
      ]),
    ]);
    expect([...firing.keys()]).toEqual(["upstream:vexa"]);
    expect(firing.get("upstream:vexa")).toMatchObject({ fields: { ratio: 1 } });
  });

  it("fires per adapter when dropped segments rose over the window", () => {
    const firing = evaluateAlerts([
      snap(0, [dropped("discord", 2)]),
      snap(300_000, [dropped("discord", 5), dropped("companion", 1)]),
    ]);
    expect(firing.get("dropped:discord")).toMatchObject({
      what: "transcript segments dropped",
      fields: {
        adapter: "discord",
        dropped: 3,
        runbook: "runbooks/meeting-degraded.md#transcription",
      },
    });
    expect(firing.get("dropped:companion")).toMatchObject({ fields: { dropped: 1 } });
  });

  it("fires per reason for say delivery failures, and once for label-less dropped audio packets", () => {
    const firing = evaluateAlerts([
      snap(0, [sayFailure("synthesize_skip", 1), packets(4)]),
      snap(300_000, [
        sayFailure("synthesize_skip", 3), // 2 over the baseline
        sayFailure("playback_error", 1), // absent in the baseline: counts from zero
        packets(4), // flat: no alert
      ]),
    ]);
    expect(firing.get("say:synthesize_skip")).toMatchObject({
      what: "say delivery failures",
      fields: {
        reason: "synthesize_skip",
        failed: 2,
        runbook: "runbooks/meeting-degraded.md#tts",
      },
    });
    expect(firing.get("say:playback_error")).toMatchObject({
      fields: { reason: "playback_error" },
    });
    expect(firing.has("audio:packets")).toBe(false);
    expect(
      evaluateAlerts([snap(0, [packets(4)]), snap(300_000, [packets(7)])]).get("audio:packets"),
    ).toMatchObject({
      what: "audio packets dropped",
      fields: { dropped: 3, runbook: "runbooks/meeting-degraded.md#discord" },
    });
  });

  it("fires once for label-less watchdog rejoins, not while the counter is flat", () => {
    const firing = evaluateAlerts([snap(0, [rejoin(2)]), snap(300_000, [rejoin(3)])]);
    expect(firing.get("voice:rejoins")).toMatchObject({
      what: "discord voice watchdog rejoins",
      fields: { rejoined: 1, runbook: "runbooks/meeting-degraded.md#discord" },
    });
    expect(
      evaluateAlerts([snap(0, [rejoin(4)]), snap(300_000, [rejoin(4)])]).has("voice:rejoins"),
    ).toBe(false);
  });

  it("fires per reason for lost egress UDP relays, not while the counter is flat", () => {
    const firing = evaluateAlerts([
      snap(0, [relayLoss("lost", 2), relayLoss("setup_failed", 1)]),
      snap(300_000, [relayLoss("lost", 4), relayLoss("setup_failed", 1)]),
    ]);
    expect(firing.get("relay:lost")).toMatchObject({
      what: "egress UDP relay losses",
      fields: { reason: "lost", lost: 2, runbook: "runbooks/meeting-degraded.md#discord" },
    });
    expect(firing.has("relay:setup_failed")).toBe(false); // flat: no replacement failures rose
    const flat = [snap(0, [relayLoss("lost", 4)]), snap(300_000, [relayLoss("lost", 4)])];
    expect(evaluateAlerts(flat).has("relay:lost")).toBe(false);
  });

  it("fires when a Vexa reconnect resync gave up over the window", () => {
    const resyncs = (value: number): Sample => ({
      name: "quorum_vexa_resync_failures_total",
      labels: {},
      value,
    });
    const firing = evaluateAlerts([snap(0, [resyncs(0)]), snap(300_000, [resyncs(2)])]);
    expect(firing.get("vexa:resync")).toEqual({
      what: "vexa reconnect resyncs failed",
      fields: { failed: 2, runbook: "runbooks/meeting-degraded.md#vexa" },
    });
    const flat = [snap(0, [resyncs(2)]), snap(300_000, [resyncs(2)])];
    expect(evaluateAlerts(flat).has("vexa:resync")).toBe(false);
  });

  it("fires when companion outbox lines were evicted over the window", () => {
    const evicted = (value: number): Sample => ({
      name: "quorum_companion_outbox_lines_evicted_total",
      labels: {},
      value,
    });
    const firing = evaluateAlerts([snap(0, [evicted(0)]), snap(300_000, [evicted(3)])]);
    expect(firing.get("companion:outbox")).toEqual({
      what: "companion outbox lines evicted",
      fields: { evicted: 3, runbook: "runbooks/meeting-degraded.md#chat-delivery" },
    });
    const flat = [snap(0, [evicted(3)]), snap(300_000, [evicted(3)])];
    expect(evaluateAlerts(flat).has("companion:outbox")).toBe(false);
  });

  it("fires when the egress proxy gave no tunnel over the window", () => {
    const tunnels = (value: number): Sample => ({
      name: "quorum_egress_tunnel_failures_total",
      labels: {},
      value,
    });
    const firing = evaluateAlerts([snap(0, [tunnels(1)]), snap(300_000, [tunnels(4)])]);
    expect(firing.get("egress:tunnel")).toEqual({
      what: "egress proxy tunnel failures",
      fields: { failed: 3, runbook: "runbooks/meeting-degraded.md#egress-proxy" },
    });
    const flat = [snap(0, [tunnels(4)]), snap(300_000, [tunnels(4)])];
    expect(evaluateAlerts(flat).has("egress:tunnel")).toBe(false);
  });

  it("fires when scheduled joins failed over the window, not while they only fired", () => {
    const firing = evaluateAlerts([
      snap(0, [scheduledJoin("fired", 1), scheduledJoin("failed", 0)]),
      snap(300_000, [scheduledJoin("fired", 4), scheduledJoin("failed", 2)]),
    ]);
    expect(firing.get("scheduled:failed")).toMatchObject({
      what: "scheduled joins failed",
      fields: { failed: 2, runbook: "runbooks/meeting-degraded.md#meetings" },
    });
    expect(firing.has("scheduled:fired")).toBe(false); // only outcome="failed" is an alert
    expect(
      evaluateAlerts([
        snap(0, [scheduledJoin("fired", 1), scheduledJoin("failed", 0)]),
        snap(300_000, [scheduledJoin("fired", 5), scheduledJoin("failed", 0)]),
      ]).has("scheduled:failed"),
    ).toBe(false);
  });

  it("does not evaluate the restart expression: a young process is a deploy, not an incident", () => {
    // time() - quorum_process_start_time_seconds < 120 is the runbook's one deliberate exception:
    // in process it would warn on every boot, and the supervisor already sees the restart.
    const start: Sample = { name: "quorum_process_start_time_seconds", labels: {}, value: 30 };
    const firing = evaluateAlerts([snap(0, [start]), snap(30_000, [start])]); // time() - start = 0
    expect(firing.size).toBe(0);
  });

  it("skips samples without the label their expression groups by", () => {
    const unlabeled: Sample[] = [
      { name: "quorum_upstream_requests_total", labels: {}, value: 9 },
      { name: "quorum_transcript_segments_dropped_total", labels: {}, value: 9 },
      { name: "quorum_say_delivery_failures_total", labels: {}, value: 9 },
    ];
    expect(evaluateAlerts([snap(0, []), snap(30_000, unlabeled)]).size).toBe(0);
  });

  it("links an adapter or service outside the fixed sets to the runbook root", () => {
    const firing = evaluateAlerts([
      snap(0, []),
      snap(30_000, [gauge("bogus", 0), request("weird", "error", 1)]),
    ]);
    expect(firing.get("adapter:bogus")?.fields.runbook).toBe("runbooks/meeting-degraded.md");
    expect(firing.get("upstream:weird")?.fields.runbook).toBe("runbooks/meeting-degraded.md");
  });

  it("links every alert to a runbook heading that exists", () => {
    // The anchors are string literals in src/alerts.ts; nothing else checks them against the
    // runbook, so a renamed heading would turn every logged runbook link dead with CI green.
    const firing = evaluateAlerts([
      snap(0, []),
      snap(30_000, [
        gauge("vexa", 0),
        gauge("discord", 0),
        request("vexa", "error", 1),
        request("transcribe", "error", 1),
        request("tts", "error", 1),
        dropped("discord", 1),
        sayFailure("synthesize_skip", 1),
        sayFailure("playback_error", 1),
        rejoin(1),
        relayLoss("lost", 1),
        relayLoss("setup_failed", 1),
        packets(1),
        { name: "quorum_egress_tunnel_failures_total", labels: {}, value: 1 },
        { name: "quorum_vexa_resync_failures_total", labels: {}, value: 1 },
        { name: "quorum_companion_outbox_lines_evicted_total", labels: {}, value: 1 },
        scheduledJoin("fired", 1),
        scheduledJoin("failed", 1),
      ]),
    ]);
    expect([...firing.keys()].sort()).toEqual([
      "adapter:discord",
      "adapter:vexa",
      "audio:packets",
      "companion:outbox",
      "dropped:discord",
      "egress:tunnel",
      "relay:lost",
      "relay:setup_failed",
      "say:playback_error",
      "say:synthesize_skip",
      "scheduled:failed",
      "upstream:transcribe",
      "upstream:tts",
      "upstream:vexa",
      "vexa:resync",
      "voice:rejoins",
    ]);
    const runbook = readFileSync(
      new URL("../runbooks/meeting-degraded.md", import.meta.url),
      "utf8",
    );
    const headings = new Set(
      [...runbook.matchAll(/^## (.+)$/gm)].map(
        (m) =>
          `#${(m[1] ?? "")
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")}`,
      ),
    );
    expect(headings.size).toBeGreaterThan(0);
    for (const alert of firing.values()) {
      const link = String(alert.fields.runbook);
      const anchor = link.slice("runbooks/meeting-degraded.md".length);
      expect(
        anchor.length,
        `${alert.what} links to the runbook root, not a section`,
      ).toBeGreaterThan(0);
      expect(
        headings.has(anchor),
        `${alert.what} links to ${anchor}, which is not a runbook heading`,
      ).toBe(true);
    }
  });

  it("keeps the contract's evaluated and external alert lists in step with the runbook", () => {
    // The contract's Metrics paragraph names how many runbook expressions quorum evaluates and
    // lists the rest as left to an external scraper. A sixteenth expression once landed in the
    // runbook but not in that list (#528), so the contract read as if quorum alerted on it.
    const runbook = readFileSync(
      new URL("../runbooks/meeting-degraded.md", import.meta.url),
      "utf8",
    );
    const contract = readFileSync(new URL("../docs/contract.md", import.meta.url), "utf8");
    const block =
      /```promql\n# evaluated by quorum\n([\s\S]*?)\n# external scraper only\n([\s\S]*?)\n```/.exec(
        runbook,
      );
    expect(block, "runbook alert block with its two groups").not.toBeNull();
    // A line indented by whitespace continues the expression above it.
    const expressions = (group: string): string[] =>
      group.split("\n").filter((line) => line.trim() !== "" && !/^\s/.test(line));
    const evaluated = expressions(block?.[1] ?? "");
    const external = expressions(block?.[2] ?? "");

    // One firing-key prefix per expression evaluateAlerts implements (see the test above).
    const inProcess = [
      "adapter",
      "audio",
      "companion",
      "dropped",
      "egress",
      "relay",
      "say",
      "scheduled",
      "upstream",
      "vexa",
      "voice",
    ];
    expect(evaluated).toHaveLength(inProcess.length);
    const words = [
      "zero",
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
    ];
    const metrics = /## Metrics\n([\s\S]*?)\n\|/.exec(contract)?.[1] ?? "";
    expect(metrics).toContain(`(${words[evaluated.length]} of them`);

    // How the contract names each external-scraper expression, keyed by the metric it reads.
    const contractNames: Record<string, string> = {
      quorum_process_start_time_seconds: "restart",
      quorum_meetings: "failed-meeting",
      quorum_sse_stalled_disconnects_total: "stalled-consumer drop",
      quorum_vexa_ws_events_total: "Vexa socket event",
      quorum_companion_vad_dropped_total: "VAD-drop",
      quorum_chat_lines_total: "chat delivery",
      quorum_say_tones_total: "dropped listening tone",
    };
    const leftOut = /are left to an external scraper/.exec(metrics);
    expect(leftOut, "contract's external-scraper list").not.toBeNull();
    const list =
      metrics
        .slice(0, leftOut?.index ?? 0)
        .split("included;")
        .pop() ?? "";
    for (const expression of external) {
      const metric = /quorum_[a-z_]+/.exec(expression)?.[0] ?? expression;
      const name = contractNames[metric];
      expect(name, `${metric} has no contract name in this test; add one`).toBeDefined();
      expect(list, `contract's external-scraper list omits ${expression}`).toContain(name);
    }
    expect(external).toHaveLength(Object.keys(contractNames).length);
  });
});

describe("UserImpactAlerts", () => {
  function rig(metrics: Metrics, windowMs = ALERT_WINDOW_MS) {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("info", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    let now = 0;
    const alerts = new UserImpactAlerts({ metrics, log, windowMs, now: () => now });
    return {
      alerts,
      lines,
      tick(ms = 30_000) {
        now += ms;
        alerts.tick();
      },
    };
  }

  it("warns once when an expression trips and notes the clear", () => {
    const m = new Metrics();
    let vexaUp = true;
    m.adapter("vexa", () => vexaUp);
    const { alerts, lines, tick } = rig(m);
    alerts.tick(); // baseline only: nothing is evaluated on the first tick
    expect(lines).toHaveLength(0);
    vexaUp = false;
    tick();
    const warns = () => lines.filter((l) => l.level === "warn");
    expect(warns()).toHaveLength(1);
    expect(warns()[0]).toMatchObject({
      msg: "metrics alert: adapter disconnected",
      adapter: "vexa",
      runbook: "runbooks/meeting-degraded.md#vexa",
    });
    tick();
    tick();
    expect(warns()).toHaveLength(1); // still firing: one line, not one per tick
    vexaUp = true;
    tick();
    expect(
      lines.some(
        (l) => l.level === "info" && l.msg === "metrics alert cleared: adapter disconnected",
      ),
    ).toBe(true);
  });

  it("still evaluates when a tick lands later than a window as long as the interval", () => {
    const m = new Metrics();
    m.adapter("vexa", () => false);
    const { alerts, lines, tick } = rig(m, ALERT_WINDOW_MS);
    alerts.tick();
    tick(ALERT_WINDOW_MS + 1);
    expect(lines.map((l) => l.msg)).toEqual(["metrics alert: adapter disconnected"]);
  });

  it("evaluates the upstream ratio and dropped counters from the rendered exposition", () => {
    const m = new Metrics();
    const { alerts, lines, tick } = rig(m);
    alerts.tick();
    for (let i = 0; i < 4; i++) {
      m.upstream("tts", "ok", 10);
    }
    m.upstream("tts", "error", 10);
    m.upstream("tts", "error", 10); // 2 of 6 requests error
    m.segmentDropped("discord");
    m.sayDeliveryFailed("synthesize_skip");
    m.discordVoiceRejoin();
    m.audioPacketDropped();
    m.scheduledJoin("failed");
    m.companionOutboxEvicted();
    tick();
    expect(lines.filter((l) => l.level === "warn").map((l) => l.msg)).toEqual([
      "metrics alert: upstream error ratio above 20%",
      "metrics alert: transcript segments dropped",
      "metrics alert: say delivery failures",
      "metrics alert: discord voice watchdog rejoins",
      "metrics alert: audio packets dropped",
      "metrics alert: scheduled joins failed",
      "metrics alert: companion outbox lines evicted",
    ]);
    expect(
      lines.find((l) => l.msg === "metrics alert: upstream error ratio above 20%"),
    ).toMatchObject({ service: "tts", ratio: 0.33 });
    expect(lines.find((l) => l.msg === "metrics alert: transcript segments dropped")).toMatchObject(
      {
        adapter: "discord",
        dropped: 1,
      },
    );
    expect(lines.find((l) => l.msg === "metrics alert: say delivery failures")).toMatchObject({
      reason: "synthesize_skip",
      failed: 1,
    });
    expect(
      lines.find((l) => l.msg === "metrics alert: discord voice watchdog rejoins"),
    ).toMatchObject({ rejoined: 1, runbook: "runbooks/meeting-degraded.md#discord" });
    expect(lines.find((l) => l.msg === "metrics alert: audio packets dropped")).toMatchObject({
      dropped: 1,
    });
    expect(lines.find((l) => l.msg === "metrics alert: scheduled joins failed")).toMatchObject({
      failed: 1,
      runbook: "runbooks/meeting-degraded.md#meetings",
    });
    expect(
      lines.find((l) => l.msg === "metrics alert: companion outbox lines evicted"),
    ).toMatchObject({ evicted: 1, runbook: "runbooks/meeting-degraded.md#chat-delivery" });
  });

  it("stops firing once the window has passed the events", () => {
    const m = new Metrics();
    const { alerts, lines, tick } = rig(m);
    alerts.tick(); // t=0: the baseline
    m.segmentDropped("companion");
    tick(); // t=30s: the drop is inside the window
    expect(lines.some((l) => l.msg === "metrics alert: transcript segments dropped")).toBe(true);
    tick(240_000); // t=270s: still inside the window
    expect(lines.filter((l) => l.level === "warn")).toHaveLength(1);
    tick(60_000); // t=330s: the baseline is gone, so the increase has left the window
    expect(lines.some((l) => l.msg === "metrics alert cleared: transcript segments dropped")).toBe(
      true,
    );
  });

  it("uses the wall clock when none is injected", () => {
    const m = new Metrics();
    m.adapter("discord", () => false);
    const lines: Record<string, unknown>[] = [];
    const alerts = new UserImpactAlerts({
      metrics: m,
      log: createLogger("info", (l) => lines.push(JSON.parse(l) as Record<string, unknown>)),
    });
    alerts.tick();
    alerts.tick();
    expect(lines.some((l) => l.msg === "metrics alert: adapter disconnected")).toBe(true);
  });
});

/** An adapter that only reports connectivity: enough for the gauge startQuorum registers. */
function disconnectedDiscord(): PlatformAdapter & { connected(): boolean } {
  return { connected: () => false } as unknown as PlatformAdapter & { connected(): boolean };
}

describe("the watcher startQuorum starts", () => {
  it("warns on a disconnected adapter once the interval has passed", async () => {
    const lines: string[] = [];
    const h = await startHarness(
      { QUORUM_METRICS_WATCH_S: "0.1" },
      async () => ({ discord: disconnectedDiscord() }),
      createLogger("info", (l) => lines.push(l)),
    );
    try {
      await until(() => lines.some((l) => l.includes("metrics alert: adapter disconnected")), 5000);
      expect(lines.some((l) => l.includes('"adapter":"discord"'))).toBe(true);
      expect(lines.some((l) => l.includes("runbooks/meeting-degraded.md#discord"))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("starts nothing when QUORUM_METRICS_WATCH_S is 0", async () => {
    const lines: string[] = [];
    const h = await startHarness(
      { QUORUM_METRICS_WATCH_S: "0" },
      async () => ({ discord: disconnectedDiscord() }),
      createLogger("info", (l) => lines.push(l)),
    );
    try {
      // Past the interval the enabled case warns in: nothing may appear.
      await new Promise((r) => setTimeout(r, 150));
      expect(lines.some((l) => l.includes("metrics alert"))).toBe(false);
    } finally {
      await h.close();
    }
  });
});
