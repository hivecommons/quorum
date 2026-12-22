import type { Logger } from "./log.js";
import type { Metrics } from "./metrics.js";

/**
 * The user-impact alert expressions from runbooks/meeting-degraded.md, evaluated in process on
 * the same Prometheus text `GET /metrics` serves. Quorum is its own scraper: nothing is pushed
 * anywhere and no data leaves the host, but the detection loop is closed (#237: the expressions
 * existed with no consumer, so a meeting that lost its transcript or voice was always reported
 * by the people in it, never by the system). The alert surface is the existing JSON log stream.
 *
 * The three expressions, over a window fixed at five minutes:
 *
 *     quorum_adapter_connected{adapter!="companion"} == 0
 *     sum by (service) (rate(quorum_upstream_requests_total{outcome="error"}[5m]))
 *       / sum by (service) (rate(quorum_upstream_requests_total[5m])) > 0.2
 *     sum by (adapter) (increase(quorum_transcript_segments_dropped_total[5m])) > 0
 *
 * The companion gauge is excluded exactly as the first expression says: it reads 0 permanently
 * on a deployment without the companion, which is a configuration question, not an outage.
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
 * Evaluates the three expressions over a window of snapshots (oldest first, newest last) and
 * returns the alerts firing now, keyed stably (`adapter:vexa`, `upstream:tts`, `dropped:discord`).
 * The gauge is read from the newest snapshot alone; each counter is differenced against the
 * oldest snapshot in the window (a ratio of rates over one window is the ratio of increases).
 */
export function evaluateAlerts(history: Snapshot[]): Map<string, FiringAlert> {
  const out = new Map<string, FiringAlert>();
  const current = history[history.length - 1];
  if (!current) {
    return out;
  }
  for (const s of current.samples) {
    const adapter = s.labels.adapter;
    if (s.name !== "quorum_adapter_connected" || adapter === undefined || adapter === "companion") {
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
  for (const s of current.samples) {
    const adapter = s.labels.adapter;
    if (s.name !== "quorum_transcript_segments_dropped_total" || adapter === undefined) {
      continue;
    }
    const dropped = s.value - (prev.get(seriesKey(s)) ?? 0);
    if (dropped > 0) {
      out.set(`dropped:${adapter}`, {
        what: "transcript segments dropped",
        fields: { adapter, dropped, runbook: `${RUNBOOK}#transcription` },
      });
    }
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
    while (this.history.length > 1) {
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
