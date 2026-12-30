import type { Logger } from "./log.js";
import type { Metrics } from "./metrics.js";

/**
 * The user-impact alert expressions from runbooks/meeting-degraded.md, evaluated in process on
 * the same Prometheus text `GET /metrics` serves. Quorum is its own scraper: nothing is pushed
 * anywhere and no data leaves the host, but the detection loop is closed (#237: the expressions
 * existed with no consumer, so a meeting that lost its transcript or voice was always reported
 * by the people in it, never by the system). The alert surface is the existing JSON log stream.
 *
 * Eleven of the runbook's user-impact expressions — the ones the runbook marks as evaluated by
 * quorum itself — over a window fixed at five minutes:
 *
 *     quorum_adapter_connected == 0
 *     sum by (service) (rate(quorum_upstream_requests_total{outcome="error"}[5m]))
 *       / sum by (service) (rate(quorum_upstream_requests_total[5m])) > 0.2
 *     sum by (adapter) (increase(quorum_transcript_segments_dropped_total[5m])) > 0
 *     sum by (reason) (increase(quorum_say_delivery_failures_total[5m])) > 0
 *     sum(increase(quorum_discord_voice_rejoins_total[5m])) > 0
 *     sum by (reason) (increase(quorum_egress_udp_relay_losses_total[5m])) > 0
 *     increase(quorum_egress_tunnel_failures_total[5m]) > 0
 *     increase(quorum_audio_packets_dropped_total[5m]) > 0
 *     increase(quorum_scheduled_joins_total{outcome="failed"}[5m]) > 0
 *     increase(quorum_vexa_resync_failures_total[5m]) > 0
 *     increase(quorum_companion_outbox_lines_evicted_total[5m]) > 0
 *
 * The runbook's remaining expressions are left to an external scraper (#361). The restart
 * expression (time() - quorum_process_start_time_seconds < 120) is a deliberate exception: a
 * freshly started process is young by definition, so in process it would warn on every deploy
 * rather than report the exit that preceded it, and the process supervisor already sees the
 * restart. The failed-meeting, Vexa socket event, VAD-drop, chat delivery and listening-tone
 * expressions are not evaluated either: the companion adapter logs its own warn line for VAD
 * drops, `chat.post` logs its own for a confirm that missed, each adapter logs its own for a
 * dropped tone, and the rest need an external scraper.
 *
 * A missing series is a configuration question, not an outage: an adapter that is not
 * configured exports no gauge at all (#313), so only a configured adapter can read 0.
 */

/** One `name{labels} value` line of the exposition text. */
export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** One scrape of the exposition, with the time it was taken at. */
export interface Snapshot {
  t: number;
  samples: Sample[];
}

/** An expression that is firing: what to log, and the fields to log with it. */
export interface FiringAlert {
  /** Completes the log messages `metrics alert: <what>` and `metrics alert cleared: <what>`. */
  what: string;
  fields: Record<string, unknown>;
}

/** The runbook's [5m]: the window every counter expression is evaluated over. */
export const ALERT_WINDOW_MS = 5 * 60_000;

/** Above this fraction of upstream requests answered error, per service, the ratio alert fires. */
const UPSTREAM_ERROR_RATIO = 0.2;

const RUNBOOK = "runbooks/meeting-degraded.md";
const ADAPTER_SECTIONS: Record<string, string> = { vexa: "#vexa", discord: "#discord" };
const SERVICE_SECTIONS: Record<string, string> = {
  vexa: "#vexa",
  transcribe: "#transcription",
  tts: "#tts",
};

const SAMPLE = /^([a-zA-Z_][a-zA-Z0-9_]*)(\{.*\})?[ \t]+(\S+)$/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

/**
 * Parses the Prometheus text `Metrics.render()` serves. Comments, blank lines and anything that
 * is not a sample line are skipped. Label values are kept as written: the families read here
 * draw theirs from fixed sets that never contain escapes.
 */
export function parseExposition(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split("\n")) {
    const m = SAMPLE.exec(line);
    if (!m?.[1] || m[3] === undefined) {
      continue;
    }
    const value = Number(m[3]);
    if (!Number.isFinite(value)) {
      continue;
    }
    const labels: Record<string, string> = {};
    for (const lm of m[2]?.matchAll(LABEL) ?? []) {
      if (lm[1] !== undefined && lm[2] !== undefined) {
        labels[lm[1]] = lm[2];
      }
    }
    samples.push({ name: m[1], labels, value });
  }
  return samples;
}

/** A series key: the name plus the labels, so the same series can be found across snapshots. */
function seriesKey(s: Sample): string {
  const labels = Object.keys(s.labels)
    .sort()
    .map((k) => `${k}=${s.labels[k]}`)
    .join(",");
  return `${s.name}{${labels}}`;
}

/**
 * Per-key increases of a counter over the window: the shared shape of every increase() expression,
 * grouped by `groupBy` when the expression has a `by` clause (a label-less counter such as
 * quorum_audio_packets_dropped_total totals under the empty key). A series that reset (fell below
 * the baseline) is skipped rather than read as an increase; a series the baseline lacks counts
 * from zero.
 */
function counterIncreases(
  prev: Map<string, number>,
  current: Snapshot,
  name: string,
  groupBy?: string,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of current.samples) {
    if (s.name !== name) {
      continue;
    }
    const key = groupBy === undefined ? "" : s.labels[groupBy];
    if (key === undefined) {
      continue; // a sample without the label its expression groups by
    }
    const delta = s.value - (prev.get(seriesKey(s)) ?? 0);
    if (delta <= 0) {
      continue;
    }
    out.set(key, (out.get(key) ?? 0) + delta);
  }
  return out;
}

/**
 * Evaluates the runbook's expressions over a window of snapshots (oldest first, newest last) and
 * returns the alerts firing now, keyed stably (`adapter:vexa`, `upstream:tts`, `dropped:discord`,
 * `say:synthesize_skip`, `voice:rejoins`, `relay:lost`, `egress:tunnel`, `audio:packets`,
 * `scheduled:failed`, `companion:outbox`). The
 * gauge is read from the newest snapshot alone; each counter is differenced against the oldest
 * snapshot in the window (a ratio of rates over one window is the ratio of increases).
 */
export function evaluateAlerts(history: Snapshot[]): Map<string, FiringAlert> {
  const out = new Map<string, FiringAlert>();
  const current = history[history.length - 1];
  if (!current) {
    return out;
  }
  for (const s of current.samples) {
    const adapter = s.labels.adapter;
    if (s.name !== "quorum_adapter_connected" || adapter === undefined) {
      continue;
    }
    if (s.value !== 0) {
      continue;
    }
    out.set(`adapter:${adapter}`, {
      what: "adapter disconnected",
      fields: { adapter, runbook: RUNBOOK + (ADAPTER_SECTIONS[adapter] ?? "") },
    });
  }
  const baseline = history[0];
  if (!baseline || baseline === current) {
    return out;
  }
  const prev = new Map<string, number>();
  for (const s of baseline.samples) {
    prev.set(seriesKey(s), s.value);
  }
  const requests = new Map<string, { total: number; errors: number }>();
  for (const s of current.samples) {
    const service = s.labels.service;
    if (s.name !== "quorum_upstream_requests_total" || service === undefined) {
      continue;
    }
    const delta = s.value - (prev.get(seriesKey(s)) ?? 0);
    if (delta < 0) {
      continue; // the counter reset; the baseline is stale for this series
    }
    const r = requests.get(service) ?? { total: 0, errors: 0 };
    r.total += delta;
    if (s.labels.outcome === "error") {
      r.errors += delta;
    }
    requests.set(service, r);
  }
  for (const [service, { total, errors }] of requests) {
    if (total <= 0 || errors / total <= UPSTREAM_ERROR_RATIO) {
      continue;
    }
    out.set(`upstream:${service}`, {
      what: "upstream error ratio above 20%",
      fields: {
        service,
        ratio: Math.round((errors / total) * 100) / 100,
        runbook: RUNBOOK + (SERVICE_SECTIONS[service] ?? ""),
      },
    });
  }
  for (const [adapter, dropped] of counterIncreases(
    prev,
    current,
    "quorum_transcript_segments_dropped_total",
    "adapter",
  )) {
    out.set(`dropped:${adapter}`, {
      what: "transcript segments dropped",
      fields: { adapter, dropped, runbook: `${RUNBOOK}#transcription` },
    });
  }
  for (const [reason, failed] of counterIncreases(
    prev,
    current,
    "quorum_say_delivery_failures_total",
    "reason",
  )) {
    out.set(`say:${reason}`, {
      what: "say delivery failures",
      fields: { reason, failed, runbook: `${RUNBOOK}#tts` },
    });
  }
  const rejoins = counterIncreases(prev, current, "quorum_discord_voice_rejoins_total").get("");
  if (rejoins !== undefined) {
    out.set("voice:rejoins", {
      what: "discord voice watchdog rejoins",
      fields: { rejoined: rejoins, runbook: `${RUNBOOK}#discord` },
    });
  }
  for (const [reason, lost] of counterIncreases(
    prev,
    current,
    "quorum_egress_udp_relay_losses_total",
    "reason",
  )) {
    out.set(`relay:${reason}`, {
      what: "egress UDP relay losses",
      fields: { reason, lost, runbook: `${RUNBOOK}#discord` },
    });
  }
  const tunnels = counterIncreases(prev, current, "quorum_egress_tunnel_failures_total").get("");
  if (tunnels !== undefined) {
    out.set("egress:tunnel", {
      what: "egress proxy tunnel failures",
      fields: { failed: tunnels, runbook: `${RUNBOOK}#egress-proxy` },
    });
  }
  const packets = counterIncreases(prev, current, "quorum_audio_packets_dropped_total").get("");
  if (packets !== undefined) {
    out.set("audio:packets", {
      what: "audio packets dropped",
      fields: { dropped: packets, runbook: `${RUNBOOK}#discord` },
    });
  }
  const failedJoins = counterIncreases(
    prev,
    current,
    "quorum_scheduled_joins_total",
    "outcome",
  ).get("failed");
  if (failedJoins !== undefined) {
    out.set("scheduled:failed", {
      what: "scheduled joins failed",
      fields: { failed: failedJoins, runbook: `${RUNBOOK}#meetings` },
    });
  }
  // A failed reconnect resync leaves its meeting stale for good: nothing re-reads it later, so
  // one ended during the outage stays live and holds a QUORUM_MAX_MEETINGS slot (#522).
  const resyncs = counterIncreases(prev, current, "quorum_vexa_resync_failures_total").get("");
  if (resyncs !== undefined) {
    out.set("vexa:resync", {
      what: "vexa reconnect resyncs failed",
      fields: { failed: resyncs, runbook: `${RUNBOOK}#vexa` },
    });
  }
  // Every evicted line is a chat line the person never saw: the companion window stopped
  // fetching while the meeting stayed live, and nothing else counts the loss — the outbox
  // rejection counter stays flat (no request is made, so none is refused) and a line posted
  // without confirm never counts as unconfirmed (#540).
  const evicted = counterIncreases(
    prev,
    current,
    "quorum_companion_outbox_lines_evicted_total",
  ).get("");
  if (evicted !== undefined) {
    out.set("companion:outbox", {
      what: "companion outbox lines evicted",
      fields: { evicted, runbook: `${RUNBOOK}#chat-delivery` },
    });
  }
  return out;
}

export interface UserImpactAlertsOptions {
  metrics: Metrics;
  log: Logger;
  /** Counter window; defaults to the runbook's five minutes. */
  windowMs?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/**
 * Watches quorum's own metrics and logs the runbook's user-impact alerts: one `warn` line when an
 * expression trips, one `info` line when it clears, never one per tick while it keeps firing.
 * The caller owns the cadence and calls {@link tick}; the first tick only records the baseline,
 * because adapters are still logging in right after boot and a gauge read then is not an outage.
 */
export class UserImpactAlerts {
  private readonly history: Snapshot[] = [];
  private firing = new Map<string, FiringAlert>();

  constructor(private readonly opts: UserImpactAlertsOptions) {}

  tick(): void {
    const t = (this.opts.now ?? Date.now)();
    this.history.push({ t, samples: parseExposition(this.opts.metrics.render()) });
    const cutoff = t - (this.opts.windowMs ?? ALERT_WINDOW_MS);
    // The previous snapshot always stays: a timer that fires late would otherwise prune it when
    // the window equals the interval, and nothing would ever be evaluated.
    while (this.history.length > 2) {
      const oldest = this.history[0];
      if (oldest === undefined || oldest.t >= cutoff) {
        break;
      }
      this.history.shift();
    }
    if (this.history.length < 2) {
      return;
    }
    const firingNow = evaluateAlerts(this.history);
    for (const [key, alert] of firingNow) {
      if (!this.firing.has(key)) {
        this.opts.log.warn(`metrics alert: ${alert.what}`, alert.fields);
      }
    }
    for (const [key, alert] of this.firing) {
      if (!firingNow.has(key)) {
        this.opts.log.info(`metrics alert cleared: ${alert.what}`, alert.fields);
      }
    }
    this.firing = firingNow;
  }
}
