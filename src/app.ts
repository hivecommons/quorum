import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { PlatformAdapter } from "./adapter.js";
import { ALERT_WINDOW_MS, UserImpactAlerts } from "./alerts.js";
import { readSecretFile, type Config } from "./config.js";
import { createHttpServer } from "./http.js";
import type { Logger } from "./log.js";
import { Metrics } from "./metrics.js";
import { Registry, type Platform } from "./meeting.js";
import { Scheduler } from "./schedule.js";
import { Quorum } from "./service.js";
import { companionAdapter } from "./companion/index.js";
import { VexaAdapter } from "./vexa/adapter.js";
import { VexaClient } from "./vexa/client.js";
import { VexaStream } from "./vexa/stream.js";

const MS_PER_S = 1000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
/** How often terminal meetings past QUORUM_MEETING_RETENTION_S are forgotten. */
const SWEEP_INTERVAL_MS = 60_000;

export interface RunningQuorum {
  server: Server;
  url: string;
  quorum: Quorum;
  /** The logger the server runs with, so the entrypoint can route process-level failures through it. */
  log: Logger;
  close(): Promise<void>;
}

/** Extra platform adapters (Discord) are wired in by the caller so they stay optional. */
export type AdapterFactory = (ctx: {
  config: Config;
  registry: Registry;
  log: Logger;
  metrics?: Metrics;
}) => Promise<
  Partial<
    Record<Platform, PlatformAdapter & { close?: () => Promise<void>; connected?: () => boolean }>
  >
>;

export async function startQuorum(
  config: Config,
  log: Logger,
  extraAdapters?: AdapterFactory,
  // The caller passes its own when something it set up first counts here (egress, in cli.ts).
  metrics: Metrics = new Metrics(),
): Promise<RunningQuorum> {
  const token = readSecretFile(config.tokenFile, "QUORUM_TOKEN_FILE");
  if (!LOOPBACK.has(config.host)) {
    if (config.listenScope === "pod") {
      // #448: the listener is explicitly marked pod-scope, so the off-loopback warning's
      // TLS-proxy advice would contradict the decided deployment. Say the true obligation
      // instead: the bearer token plus the ingress restriction is the security boundary.
      log.info(
        "QUORUM_LISTEN is not a loopback address and QUORUM_LISTEN_SCOPE=pod: the listener is marked same-cluster pod-scope - the bearer token plus the ingress NetworkPolicy that admits only the consumer's pods is the boundary, so keep that policy default-deny (README, Putting quorum on a network)",
        {
          host: config.host,
        },
      );
    } else {
      log.warn(
        "QUORUM_LISTEN is not a loopback address; quorum serves cleartext HTTP where the bearer token is the only authentication - put a TLS-terminating reverse proxy or tunnel in front of it before exposing it to a network you do not fully trust (README, Putting quorum on a network)",
        {
          host: config.host,
        },
      );
    }
  }
  if (config.egressProxy) {
    metrics.egressProxyConfigured();
  }
  const registry = new Registry(config.meetingRetentionS * MS_PER_S, log);
  // The meetings gauge is computed from the registry on every scrape, like the adapter gauges.
  metrics.meetings(() => registry.all());
  const adapters: Partial<Record<Platform, PlatformAdapter & { close?: () => Promise<void> }>> = {};
  let stream: VexaStream | undefined;

  if (config.vexaUrl) {
    const apiKey = (): string => readSecretFile(config.vexaApiKeyFile, "QUORUM_VEXA_API_KEY_FILE");
    const client = new VexaClient({
      baseUrl: config.vexaUrl,
      apiKey,
      timeoutMs: config.vexaTimeoutMs,
      metrics,
    });
    stream = new VexaStream({
      baseUrl: config.vexaUrl,
      apiKey,
      backoffMinMs: config.wsBackoffMinMs,
      backoffMaxMs: config.wsBackoffMaxMs,
      log,
      metrics,
    });
    const vexa = new VexaAdapter({
      client,
      stream,
      registry,
      log,
      metrics,
      lobbyTimeoutS: config.lobbyTimeoutS,
      echoWindowS: config.echoWindowS,
      chatConfirmTimeoutMs: config.chatConfirmTimeoutMs,
      chatConfirmPollMs: config.chatConfirmPollMs,
      sayConfirmTimeoutMs: config.sayConfirmTimeoutMs,
      sayPollMs: config.sayPollMs,
      leaveDrainTimeoutMs: config.leaveDrainTimeoutMs,
      resyncRetryMs: config.vexaResyncRetryMs,
    });
    adapters.google_meet = vexa;
    adapters.teams = vexa;
    adapters.zoom = vexa;
    // The gateway socket only exists while a meeting is followed, so idle counts as connected.
    const followed = stream;
    metrics.adapter("vexa", () => followed.connected || followed.subscriptions === 0);
  } else {
    log.info("QUORUM_VEXA_URL is unset: Meet, Teams and Zoom answer platform_unavailable");
  }
  const companion = companionAdapter(config, log, metrics);
  adapters.companion = companion;
  // Like vexa (config.vexaUrl) and discord, the gauge exists only when the adapter is
  // configured: without a transcriber or text segments the companion cannot serve meetings,
  // and a missing series is a configuration question, not a permanent 0 an alert reads as down.
  if (config.transcribeUrl || config.companionTextSegments) {
    metrics.adapter("companion", () => companion.connected());
  }
  if (extraAdapters) {
    const extra = await extraAdapters({ config, registry, log, metrics });
    Object.assign(adapters, extra);
    const discord = extra.discord;
    if (discord?.connected) {
      metrics.adapter("discord", () => discord.connected?.() ?? false);
    }
  }

  // The scheduler's fire callback runs long after both objects exist, so it may name quorum
  // before its declaration.
  const scheduler = new Scheduler({
    registry,
    log,
    maxPending: config.scheduleMaxPending,
    metrics,
    fire: (args, scheduleId) => quorum.join(args, scheduleId),
  });
  // The pending gauge is computed from the scheduler on every scrape, like the meetings gauge.
  metrics.schedules(() => scheduler.list().length);
  const quorum: Quorum = new Quorum({ config, registry, adapters, log, scheduler, metrics });
  const server = createHttpServer({ quorum, config, log, token, companion, metrics });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
  const url = `http://${host}:${addr.port}`;
  const sweeper = setInterval(() => registry.sweep(), SWEEP_INTERVAL_MS);
  sweeper.unref();
  // The runbook's user-impact alert expressions, evaluated on quorum's own metrics so the
  // detection loop does not depend on an external scraper (no deploy tree runs one).
  let alertsTimer: ReturnType<typeof setInterval> | undefined;
  if (config.metricsWatchS > 0) {
    const watchIntervalMs = config.metricsWatchS * MS_PER_S;
    const alerts = new UserImpactAlerts({
      metrics,
      log,
      // An interval past the window would leave no pair of snapshots inside it, silently
      // disabling the counter alerts; the window grows to the interval instead.
      windowMs: Math.max(ALERT_WINDOW_MS, watchIntervalMs),
    });
    alerts.tick();
    alertsTimer = setInterval(() => alerts.tick(), watchIntervalMs);
    alertsTimer.unref();
  }
  log.info("quorum listening", { url, platforms: Object.keys(adapters) });

  return {
    server,
    url,
    quorum,
    log,
    async close() {
      clearInterval(sweeper);
      if (alertsTimer) {
        clearInterval(alertsTimer);
      }
      scheduler.stop();
      stream?.stop();
      const unique = new Set(Object.values(adapters));
      await Promise.all([...unique].map((a) => a?.close?.()));
      // Stop listening first: SSE streams the close destroys then read as quorum's own close.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
