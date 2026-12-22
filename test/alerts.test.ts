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
  it("flags a disconnected non-companion adapter, not the companion or a connected one", () => {
    const firing = evaluateAlerts([
      snap(0, []),
      snap(30_000, [gauge("vexa", 0), gauge("companion", 0), gauge("discord", 1)]),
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

  it("skips samples without the label their expression groups by", () => {
    const unlabeled: Sample[] = [
      { name: "quorum_upstream_requests_total", labels: {}, value: 9 },
      { name: "quorum_transcript_segments_dropped_total", labels: {}, value: 9 },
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
    tick();
    expect(lines.filter((l) => l.level === "warn").map((l) => l.msg)).toEqual([
      "metrics alert: upstream error ratio above 20%",
      "metrics alert: transcript segments dropped",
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
      { QUORUM_METRICS_WATCH_S: "1" },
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
      await new Promise((r) => setTimeout(r, 1500));
      expect(lines.some((l) => l.includes("metrics alert"))).toBe(false);
    } finally {
      await h.close();
    }
  });
});
