import { readFileSync } from "node:fs";
import { addSecret, parseLevel, type LogLevel } from "./log.js";
import { QuorumError } from "./errors.js";
import type { EgressProxy } from "./egress/tunnel.js";
import { DEFAULT_ZOOM_HOSTED_DOMAINS, parseHostedZoomList } from "./urls.js";

/**
 * Runtime configuration, read once from the environment. Every numeric limit is an env var with
 * the default shown in DEFAULTS (docs/contract.md: "Every numeric limit in this file is an env var
 * with the default shown"). Secrets are never held here: only the paths of the files hive writes
 * them to, read on use so hive can rotate a key without restarting quorum.
 */

/**
 * Consumer-neutral words sent with every transcription request as prompt and hotwords;
 * QUORUM_TRANSCRIBE_HOTWORDS replaces it. Only what every deployment says regardless of who
 * runs it: the "leave" of the removal phrase ("<bot name> leave", said aloud to the bot) and
 * general software-meeting vocabulary Whisper misheard in real meetings ("pull request" as
 * "full requests", "Kubernetes" as "Cuba needs"). A deployment whose meetings carry their own
 * vocabulary (hive's does: its attendant's name, its repo and project names) sets
 * QUORUM_TRANSCRIBE_HOTWORDS to it; the bot's display name is always sent as a hint on its own.
 * Order matters: Whisper weighs the first hints most, and with "leave" anywhere but right after
 * the name, "<name> leave." comes back as a surname ("Betty leave." as "Betty Lee").
 */
export const DEFAULT_TRANSCRIBE_HOTWORDS = "leave, pull request, PR, issue, docs, Kubernetes, RFC";

/**
 * The join notice (#240): the participant-facing floor every consumer inherits. Posted in the
 * meeting chat when a meeting first goes live, so a person who never saw a consent prompt still
 * learns that an agent joined and transcribes. QUORUM_JOIN_NOTICE replaces the text; set to an
 * off word (off/none/false/no/0) or empty it is suppressed, which is what a consumer that posts
 * its own notice (hive, meetings.consent_text) does.
 */
export const DEFAULT_JOIN_NOTICE =
  "Note: an AI assistant has joined this meeting. It transcribes what is said and shares the " +
  "transcript with its operator. Ask for it to leave, or for its transcript to be erased, at " +
  "any time.";

export const DEFAULTS = {
  listen: "127.0.0.1:8765",
  chatMaxChars: 2000,
  sayMaxChars: 1000,
  transcriptBuffer: 2000,
  lobbyTimeoutS: 600,
  vexaTimeoutMs: 15_000,
  wsBackoffMinMs: 1000,
  wsBackoffMaxMs: 30_000,
  vexaResyncRetryMs: 1000,
  sseHeartbeatS: 15,
  sseStallDeadlineMs: 30_000,
  meetingRetentionS: 3600,
  maxBodyBytes: 1_048_576,
  echoWindowS: 120,
  discordSilenceMs: 500,
  discordMinSegmentMs: 300,
  discordMaxSegmentS: 30,
  discordVadThreshold: 500,
  noiseSuppression: "rnnoise" as const,
  noiseThreshold: 500,
  noiseHangoverMs: 300,
  noiseHighpassHz: 0,
  noiseFloorRatio: 0,
  noiseStatsIntervalS: 60,
  discordJoinTimeoutS: 20,
  discordRequestTtlS: 300,
  discordAudioWatchdogS: 90,
  discordGatewayGraceS: 30,
  discordPlaybackGraceMs: 5000,
  transcribeModel: "whisper-1",
  transcribeTimeoutMs: 60_000,
  transcribeMaxAttempts: 4,
  transcribeBackoffBaseMs: 250,
  transcribeBackoffMaxMs: 4000,
  ttsVoice: "af_heart",
  ttsModel: "tts-1",
  ttsTimeoutMs: 30_000,
  ttsCacheMaxBytes: 33_554_432,
  leaveDrainTimeoutMs: 8000,
  sayPrewarmMaxLines: 32,
  chatConfirmTimeoutMs: 30_000,
  chatConfirmPollMs: 500,
  sayConfirmTimeoutMs: 60_000,
  sayPollMs: 200,
  companionMaxChunkBytes: 131_072,
  companionSilenceMs: 500,
  companionEarlyMs: 100,
  companionMinSpeechMs: 300,
  companionMaxSegmentS: 20,
  companionVadThreshold: 500,
  companionOutboxMax: 200,
  companionTranscribeBacklogMax: 20,
  companionConnectedMs: 5000,
  companionToneTtlMs: 4000,
  companionWatchdogS: 300,
  bargeIn: false,
  companionTextSegments: false,
  scheduleMaxPending: 100,
  maxMeetings: 20,
  metricsWatchS: 30,
} as const;

export type DiscordCommandScope = "guild" | "global" | "off";

/**
 * The listener's trust scope (QUORUM_LISTEN_SCOPE, #448): `pod` marks the listener as reached
 * only by pods an ingress NetworkPolicy admits in the same cluster — hive's pod mode
 * (hivecommons/hive#27251). Undefined: the default posture, where an off-loopback listen draws
 * the TLS-proxy warning.
 */
export type ListenScope = "pod";

export interface Config {
  host: string;
  port: number;
  /**
   * The listener's trust scope (QUORUM_LISTEN_SCOPE, #448): `pod` says the listener is reached
   * only by pods an ingress NetworkPolicy admits in the same cluster, so an off-loopback listen
   * is the decided deployment (hive's pod mode) rather than a TLS-proxy candidate. Undefined:
   * the default posture, with the off-loopback warning.
   */
  listenScope: ListenScope | undefined;
  tokenFile: string | undefined;
  vexaUrl: string | undefined;
  vexaApiKeyFile: string | undefined;
  discordTokenFile: string | undefined;
  discordCommands: DiscordCommandScope;
  /** Name of the Discord slash command (QUORUM_DISCORD_COMMAND_NAME, default `hive`). */
  discordCommandName: string;
  vexaVoiceDefault: boolean;
  transcribeUrl: string | undefined;
  transcribeTokenFile: string | undefined;
  transcribeLanguage: string | undefined;
  /** The `model` sent to the transcription service (QUORUM_TRANSCRIBE_MODEL, default `whisper-1`). */
  transcribeModel: string;
  /** Vocabulary for the transcription prompt and hotwords (QUORUM_TRANSCRIBE_HOTWORDS, comma-separated). */
  transcribeHotwords: string[];
  /**
   * Hostnames accepted as Zoom fronted on an organisation's domain (QUORUM_ZOOM_HOSTED_DOMAINS,
   * comma-separated; "*.x" or ".x" also matches subdomains). Empty turns the branch off.
   */
  zoomHostedDomains: string[];
  ttsUrl: string | undefined;
  ttsTokenFile: string | undefined;
  ttsVoice: string;
  /** The `model` sent to the TTS service (QUORUM_TTS_MODEL, default `tts-1`). */
  ttsModel: string;
  ttsTimeoutMs: number;
  /** Most synthesized speech kept for reuse (QUORUM_TTS_CACHE_MAX_BYTES; 24 kHz mono PCM). */
  ttsCacheMaxBytes: number;
  /** Longest a leave waits for speech and chat already on their way (QUORUM_LEAVE_DRAIN_TIMEOUT_MS). */
  leaveDrainTimeoutMs: number;
  /** Most lines one say.prewarm call may name (QUORUM_SAY_PREWARM_MAX_LINES). */
  sayPrewarmMaxLines: number;
  chatMaxChars: number;
  chatConfirmTimeoutMs: number;
  chatConfirmPollMs: number;
  sayConfirmTimeoutMs: number;
  sayMaxChars: number;
  /** How often a spoken line's playback record is read on Vexa (QUORUM_SAY_POLL_MS). */
  sayPollMs: number;
  transcriptBuffer: number;
  lobbyTimeoutS: number;
  vexaTimeoutMs: number;
  wsBackoffMinMs: number;
  wsBackoffMaxMs: number;
  /** Delay before the one retry of a reconnect resync (QUORUM_VEXA_RESYNC_RETRY_MS). */
  vexaResyncRetryMs: number;
  sseHeartbeatS: number;
  /**
   * How long an SSE /events stream may stay unread — a write the socket cannot take — before
   * quorum drops it (QUORUM_SSE_STALL_DEADLINE_MS; 0 off). A dropped consumer resubscribes with
   * `after_seq` and replays what it missed; without the deadline a consumer that stalls with its
   * socket still open makes Node buffer the stream without bound while every metric, log and
   * alert keeps reporting the feed healthy.
   */
  sseStallDeadlineMs: number;
  meetingRetentionS: number;
  maxBodyBytes: number;
  echoWindowS: number;
  discordSilenceMs: number;
  discordMinSegmentMs: number;
  discordMaxSegmentS: number;
  /** Frame RMS (int16 scale) a Discord segment's speech must reach; quieter edges are trimmed. */
  discordVadThreshold: number;
  /**
   * Discord receive noise handling (QUORUM_NOISE_SUPPRESSION): `rnnoise` (default) runs the
   * bundled RNNoise and then the speech gate, falling back to the gate alone if RNNoise cannot
   * load; `gate` is the cheap energy gate only; `off` passes everything through.
   */
  noiseSuppression: "gate" | "rnnoise" | "off";
  /** Frame RMS (int16 scale) that opens a Discord speaker's gate (QUORUM_NOISE_THRESHOLD). */
  noiseThreshold: number;
  /** How long the gate stays open after the last speech frame (QUORUM_NOISE_HANGOVER_MS). */
  noiseHangoverMs: number;
  /** High-pass cutoff in Hz applied before the gate; 0 disables (QUORUM_NOISE_HIGHPASS_HZ). */
  noiseHighpassHz: number;
  /** Adaptive floor multiplier: threshold is at least floor*ratio; 0 disables (QUORUM_NOISE_FLOOR_RATIO). */
  noiseFloorRatio: number;
  /** How often each speaker's gate counters are logged; 0 disables (QUORUM_NOISE_STATS_INTERVAL_S). */
  noiseStatsIntervalS: number;
  discordJoinTimeoutS: number;
  discordRequestTtlS: number;
  /**
   * How long a Discord voice connection may stay not-Ready before the watchdog warns and rejoins
   * once, then fails the meeting as audio_connection_lost (QUORUM_DISCORD_AUDIO_WATCHDOG_S; 0 off).
   */
  discordAudioWatchdogS: number;
  /**
   * How long the Discord gateway may stay lost before quorum reports Discord as disconnected
   * (QUORUM_DISCORD_GATEWAY_GRACE_S; 0 never drops the gauge). discord.js reconnects on its own;
   * the grace keeps a brief reconnect from flapping quorum_adapter_connected.
   */
  discordGatewayGraceS: number;
  /**
   * How long a Discord speech clip or listening tone may run past its own length before the
   * playback safety timer cuts it (QUORUM_DISCORD_PLAYBACK_GRACE_MS; fractions allowed so a
   * test can shrink it). A player that neither finishes nor errors within the grace is stalled.
   */
  discordPlaybackGraceMs: number;
  transcribeTimeoutMs: number;
  transcribeMaxAttempts: number;
  transcribeBackoffBaseMs: number;
  transcribeBackoffMaxMs: number;
  companionMaxChunkBytes: number;
  companionSilenceMs: number;
  /** Silence after speech at which an open utterance is transcribed ahead of its end; 0 turns it off. */
  companionEarlyMs: number;
  companionMinSpeechMs: number;
  companionMaxSegmentS: number;
  companionVadThreshold: number;
  companionOutboxMax: number;
  /** Most utterances waiting for transcription per meeting; more are dropped (QUORUM_COMPANION_TRANSCRIBE_BACKLOG_MAX). */
  companionTranscribeBacklogMax: number;
  /** A companion that fetched its outbox this recently is connected and can play the tone. */
  companionConnectedMs: number;
  /** A listening tone the companion has not fetched this long after it was asked for is dropped. */
  companionToneTtlMs: number;
  /**
   * How long a live companion meeting's window may go without fetching its outbox before the
   * staleness watchdog fails the meeting as companion_lost (QUORUM_COMPANION_WATCHDOG_S; 0 off).
   * A companion that never fetched at all after the join is failed after twice the window: the
   * page may simply be slow to open. The default is in minutes, not seconds, because a browser
   * throttles a background tab's timers far below the QUORUM_COMPANION_CONNECTED_MS speech
   * window, and a throttled-but-alive page still fetches at that cadence.
   */
  companionWatchdogS: number;
  /**
   * Stop a spoken line when a person starts talking (QUORUM_BARGE_IN; default false). On the
   * companion the trigger is speech on the `mic` channel; on Discord it is a user's speaking
   * start. Off by default because it is a behaviour change people notice and because the
   * energy-only segmenter still false-triggers on echo and noise.
   */
  bargeIn: boolean;
  /**
   * Accept text segments from a companion that transcribes on the person's own computer
   * (QUORUM_COMPANION_TEXT_SEGMENTS; default false, spike B on hivecommons/hive#21410): the
   * companion POSTs transcribed utterances to /companion/segments instead of PCM to
   * /companion/audio, so a companion meeting needs no QUORUM_TRANSCRIBE_URL. Off by default:
   * the route answers 404, exactly as before, and audio chunks remain the only input.
   */
  companionTextSegments: boolean;
  /** Most scheduled joins kept pending at once (QUORUM_SCHEDULE_MAX_PENDING). */
  scheduleMaxPending: number;
  /**
   * Most meetings one process holds at once, counting every meeting not yet ended, failed or
   * blocked (QUORUM_MAX_MEETINGS). A join past it answers rate_limited instead of degrading
   * silently; a scheduled join that fires at the cap fails the same way. The default is measured
   * for the Vexa platforms only, not Discord or companion audio (runbooks/meeting-envelope.md).
   */
  maxMeetings: number;
  /**
   * The join notice text (QUORUM_JOIN_NOTICE, default DEFAULT_JOIN_NOTICE; #240). Undefined means
   * no notice: the operator (or a consumer that posts its own, like hive) suppressed it.
   */
  joinNotice: string | undefined;
  /**
   * How often quorum evaluates the runbook's user-impact alert expressions over its own
   * Prometheus exposition, logging a warn line when one trips (QUORUM_METRICS_WATCH_S; 0 off).
   */
  metricsWatchS: number;
  /** The proxy outbound connections go through (QUORUM_EGRESS_PROXY; #378). Undefined: none. */
  egressProxy: EgressProxy | undefined;
  /** The NO_PROXY list of destinations reached directly although egressProxy is set. */
  noProxy: string;
  logLevel: LogLevel;
}

type Env = Record<string, string | undefined>;

function optional(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = optional(env, name);
  if (raw === undefined) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function nonNegativeInt(env: Env, name: string, fallback: number): number {
  const raw = optional(env, name);
  if (raw === undefined) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * A non-negative number of seconds (or of `unit`); fractions allowed so a window can be
 * sub-second (tests).
 */
function nonNegativeSeconds(env: Env, name: string, fallback: number, unit = "seconds"): number {
  const raw = optional(env, name);
  if (raw === undefined) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a non-negative number of ${unit}, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** A positive number of seconds; fractions allowed so a window can be sub-second (tests). */
function positiveSeconds(env: Env, name: string, fallback: number): number {
  const raw = optional(env, name);
  if (raw === undefined) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive number of seconds, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** Parses "host:port", "[v6]:port" or ":port" (loopback host). */
export function parseListen(raw: string): { host: string; port: number } {
  const m = /^(?:\[([^\]]+)\]|([^:]*)):(\d{1,5})$/.exec(raw.trim());
  const port = m ? Number(m[3]) : NaN;
  const MAX_PORT = 65_535;
  if (!m || port > MAX_PORT) {
    throw new Error(`QUORUM_LISTEN must be host:port, got ${JSON.stringify(raw)}`);
  }
  const host = m[1] ?? (m[2] || "127.0.0.1");
  return { host, port };
}

function nonNegativeNumber(env: Env, name: string, fallback: number): number {
  const raw = optional(env, name);
  if (raw === undefined) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a non-negative number, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function noiseMode(env: Env): "gate" | "rnnoise" | "off" {
  const v = (optional(env, "QUORUM_NOISE_SUPPRESSION") ?? DEFAULTS.noiseSuppression).toLowerCase();
  if (v === "gate" || v === "rnnoise" || v === "off") {
    return v;
  }
  throw new Error(
    `QUORUM_NOISE_SUPPRESSION must be gate, rnnoise or off, got ${JSON.stringify(v)}`,
  );
}

function bool(env: Env, name: string): boolean {
  const v = (optional(env, name) ?? "false").toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(v)) {
    return false;
  }
  throw new Error(`${name} must be true or false, got ${JSON.stringify(v)}`);
}

/** Unset: the default allowlist. Set but empty: the hosted-Zoom branch is off. */
function hostedZoomDomains(env: Env): string[] {
  const raw = env["QUORUM_ZOOM_HOSTED_DOMAINS"];
  if (raw === undefined) {
    return [...DEFAULT_ZOOM_HOSTED_DOMAINS];
  }
  try {
    return parseHostedZoomList(raw);
  } catch (err) {
    throw new Error(`QUORUM_ZOOM_HOSTED_DOMAINS: ${(err as Error).message}`, { cause: err });
  }
}

function commandScope(env: Env): DiscordCommandScope {
  const v = optional(env, "QUORUM_DISCORD_COMMANDS") ?? "guild";
  if (v === "guild" || v === "global" || v === "off") {
    return v;
  }
  throw new Error(`QUORUM_DISCORD_COMMANDS must be guild, global or off, got ${JSON.stringify(v)}`);
}

/**
 * QUORUM_LISTEN_SCOPE: `pod` marks the listener pod-scope (#448). Unset: the default posture.
 * Any other value is refused, so a consumer that misconfigures the marking fails loudly instead
 * of silently keeping the off-loopback warning whose advice the deployment contradicts.
 */
function listenScope(env: Env): ListenScope | undefined {
  const v = optional(env, "QUORUM_LISTEN_SCOPE");
  if (v === undefined || v === "pod") {
    return v;
  }
  throw new Error(`QUORUM_LISTEN_SCOPE must be pod or unset, got ${JSON.stringify(v)}`);
}

/** Discord's rule for a slash command name: 1-32 lowercase letters, digits, `-` or `_`. */
const DISCORD_COMMAND_NAME = /^[-_a-z0-9]{1,32}$/;

function commandName(env: Env): string {
  const v = optional(env, "QUORUM_DISCORD_COMMAND_NAME") ?? "hive";
  if (DISCORD_COMMAND_NAME.test(v)) {
    return v;
  }
  throw new Error(
    "QUORUM_DISCORD_COMMAND_NAME must be 1-32 lowercase letters, digits, - or _, got " +
      JSON.stringify(v),
  );
}

/** Set to one of these (or empty), QUORUM_JOIN_NOTICE posts no notice: the consumer's own stands. */
const NOTICE_OFF = new Set(["", "off", "none", "false", "no", "0"]);

/**
 * The join notice text. Unset: the default floor. An off word or empty: suppressed — what a
 * consumer that posts its own notice (hive, meetings.consent_text) configures. Any other value:
 * that text, in place of the default.
 */
function joinNotice(env: Env): string | undefined {
  const raw = env["QUORUM_JOIN_NOTICE"];
  if (raw === undefined) {
    return DEFAULT_JOIN_NOTICE;
  }
  const v = raw.trim();
  return NOTICE_OFF.has(v.toLowerCase()) ? undefined : v;
}

const EGRESS_DEFAULT_PORTS = { http: 80, socks5: 1080 } as const;

/**
 * QUORUM_EGRESS_PROXY and NO_PROXY. The messages never repeat the value: someone may have put a
 * password in it, which is refused because secrets only ever reach quorum in files.
 */
export function loadEgress(env: Env): Pick<Config, "egressProxy" | "noProxy"> {
  const noProxy = optional(env, "NO_PROXY") ?? optional(env, "no_proxy") ?? "";
  const raw = optional(env, "QUORUM_EGRESS_PROXY");
  if (raw === undefined) {
    return { egressProxy: undefined, noProxy };
  }
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  const protocol = url?.protocol.slice(0, -1);
  if (!url?.hostname || (protocol !== "http" && protocol !== "socks5")) {
    throw new Error("QUORUM_EGRESS_PROXY must be http://host:port or socks5://host:port");
  }
  if (url.username || url.password) {
    throw new Error("QUORUM_EGRESS_PROXY must not carry credentials");
  }
  if (!["", "/"].includes(url.pathname) || url.search || url.hash) {
    throw new Error("QUORUM_EGRESS_PROXY must not carry a path, query or fragment");
  }
  return {
    egressProxy: {
      protocol,
      host: url.hostname.replace(/^\[(.*)\]$/, "$1"),
      port: Number(url.port) || EGRESS_DEFAULT_PORTS[protocol],
    },
    noProxy,
  };
}

export function loadConfig(env: Env = process.env): Config {
  const { host, port } = parseListen(optional(env, "QUORUM_LISTEN") ?? DEFAULTS.listen);
  const chatMaxChars = positiveInt(env, "QUORUM_CHAT_MAX_CHARS", DEFAULTS.chatMaxChars);
  const notice = joinNotice(env);
  if (notice !== undefined && notice.length > chatMaxChars) {
    throw new Error(
      `QUORUM_JOIN_NOTICE is ${notice.length} characters; the limit is QUORUM_CHAT_MAX_CHARS=${chatMaxChars}`,
    );
  }
  return {
    host,
    port,
    listenScope: listenScope(env),
    tokenFile: optional(env, "QUORUM_TOKEN_FILE"),
    vexaUrl: optional(env, "QUORUM_VEXA_URL")?.replace(/\/+$/, ""),
    vexaApiKeyFile: optional(env, "QUORUM_VEXA_API_KEY_FILE"),
    discordTokenFile: optional(env, "QUORUM_DISCORD_TOKEN_FILE"),
    discordCommands: commandScope(env),
    discordCommandName: commandName(env),
    vexaVoiceDefault: bool(env, "QUORUM_VEXA_VOICE"),
    transcribeUrl: optional(env, "QUORUM_TRANSCRIBE_URL")?.replace(/\/+$/, ""),
    transcribeTokenFile: optional(env, "QUORUM_TRANSCRIBE_TOKEN_FILE"),
    transcribeLanguage: optional(env, "QUORUM_TRANSCRIBE_LANGUAGE"),
    transcribeModel: optional(env, "QUORUM_TRANSCRIBE_MODEL") ?? DEFAULTS.transcribeModel,
    transcribeHotwords: (optional(env, "QUORUM_TRANSCRIBE_HOTWORDS") ?? DEFAULT_TRANSCRIBE_HOTWORDS)
      .split(",")
      .map((w) => w.trim())
      .filter(Boolean),
    zoomHostedDomains: hostedZoomDomains(env),
    ttsUrl: optional(env, "QUORUM_TTS_URL")?.replace(/\/+$/, ""),
    ttsTokenFile: optional(env, "QUORUM_TTS_TOKEN_FILE"),
    ttsVoice: optional(env, "QUORUM_TTS_VOICE") ?? DEFAULTS.ttsVoice,
    ttsModel: optional(env, "QUORUM_TTS_MODEL") ?? DEFAULTS.ttsModel,
    ttsTimeoutMs: positiveInt(env, "QUORUM_TTS_TIMEOUT_MS", DEFAULTS.ttsTimeoutMs),
    ttsCacheMaxBytes: positiveInt(env, "QUORUM_TTS_CACHE_MAX_BYTES", DEFAULTS.ttsCacheMaxBytes),
    leaveDrainTimeoutMs: nonNegativeInt(
      env,
      "QUORUM_LEAVE_DRAIN_TIMEOUT_MS",
      DEFAULTS.leaveDrainTimeoutMs,
    ),
    sayPrewarmMaxLines: positiveInt(
      env,
      "QUORUM_SAY_PREWARM_MAX_LINES",
      DEFAULTS.sayPrewarmMaxLines,
    ),
    chatMaxChars,
    joinNotice: notice,
    chatConfirmTimeoutMs: positiveInt(
      env,
      "QUORUM_CHAT_CONFIRM_TIMEOUT_MS",
      DEFAULTS.chatConfirmTimeoutMs,
    ),
    chatConfirmPollMs: positiveInt(env, "QUORUM_CHAT_CONFIRM_POLL_MS", DEFAULTS.chatConfirmPollMs),
    sayConfirmTimeoutMs: positiveInt(
      env,
      "QUORUM_SAY_CONFIRM_TIMEOUT_MS",
      DEFAULTS.sayConfirmTimeoutMs,
    ),
    sayMaxChars: positiveInt(env, "QUORUM_SAY_MAX_CHARS", DEFAULTS.sayMaxChars),
    sayPollMs: positiveInt(env, "QUORUM_SAY_POLL_MS", DEFAULTS.sayPollMs),
    transcriptBuffer: positiveInt(env, "QUORUM_TRANSCRIPT_BUFFER", DEFAULTS.transcriptBuffer),
    lobbyTimeoutS: positiveInt(env, "QUORUM_LOBBY_TIMEOUT_S", DEFAULTS.lobbyTimeoutS),
    vexaTimeoutMs: positiveInt(env, "QUORUM_VEXA_TIMEOUT_MS", DEFAULTS.vexaTimeoutMs),
    wsBackoffMinMs: positiveInt(env, "QUORUM_VEXA_WS_BACKOFF_MIN_MS", DEFAULTS.wsBackoffMinMs),
    wsBackoffMaxMs: positiveInt(env, "QUORUM_VEXA_WS_BACKOFF_MAX_MS", DEFAULTS.wsBackoffMaxMs),
    vexaResyncRetryMs: nonNegativeInt(
      env,
      "QUORUM_VEXA_RESYNC_RETRY_MS",
      DEFAULTS.vexaResyncRetryMs,
    ),
    sseHeartbeatS: positiveSeconds(env, "QUORUM_SSE_HEARTBEAT_S", DEFAULTS.sseHeartbeatS),
    sseStallDeadlineMs: nonNegativeInt(
      env,
      "QUORUM_SSE_STALL_DEADLINE_MS",
      DEFAULTS.sseStallDeadlineMs,
    ),
    meetingRetentionS: positiveInt(env, "QUORUM_MEETING_RETENTION_S", DEFAULTS.meetingRetentionS),
    maxBodyBytes: positiveInt(env, "QUORUM_MAX_BODY_BYTES", DEFAULTS.maxBodyBytes),
    echoWindowS: positiveInt(env, "QUORUM_ECHO_WINDOW_S", DEFAULTS.echoWindowS),
    discordSilenceMs: positiveInt(env, "QUORUM_DISCORD_SILENCE_MS", DEFAULTS.discordSilenceMs),
    discordMinSegmentMs: positiveInt(
      env,
      "QUORUM_DISCORD_MIN_SEGMENT_MS",
      DEFAULTS.discordMinSegmentMs,
    ),
    discordMaxSegmentS: positiveInt(
      env,
      "QUORUM_DISCORD_MAX_SEGMENT_S",
      DEFAULTS.discordMaxSegmentS,
    ),
    discordVadThreshold: positiveInt(
      env,
      "QUORUM_DISCORD_VAD_THRESHOLD",
      DEFAULTS.discordVadThreshold,
    ),
    noiseSuppression: noiseMode(env),
    noiseThreshold: nonNegativeInt(env, "QUORUM_NOISE_THRESHOLD", DEFAULTS.noiseThreshold),
    noiseHangoverMs: nonNegativeInt(env, "QUORUM_NOISE_HANGOVER_MS", DEFAULTS.noiseHangoverMs),
    noiseHighpassHz: nonNegativeInt(env, "QUORUM_NOISE_HIGHPASS_HZ", DEFAULTS.noiseHighpassHz),
    noiseFloorRatio: nonNegativeNumber(env, "QUORUM_NOISE_FLOOR_RATIO", DEFAULTS.noiseFloorRatio),
    noiseStatsIntervalS: nonNegativeInt(
      env,
      "QUORUM_NOISE_STATS_INTERVAL_S",
      DEFAULTS.noiseStatsIntervalS,
    ),
    discordJoinTimeoutS: positiveInt(
      env,
      "QUORUM_DISCORD_JOIN_TIMEOUT_S",
      DEFAULTS.discordJoinTimeoutS,
    ),
    discordRequestTtlS: positiveInt(
      env,
      "QUORUM_DISCORD_REQUEST_TTL_S",
      DEFAULTS.discordRequestTtlS,
    ),
    discordAudioWatchdogS: nonNegativeSeconds(
      env,
      "QUORUM_DISCORD_AUDIO_WATCHDOG_S",
      DEFAULTS.discordAudioWatchdogS,
    ),
    discordGatewayGraceS: nonNegativeSeconds(
      env,
      "QUORUM_DISCORD_GATEWAY_GRACE_S",
      DEFAULTS.discordGatewayGraceS,
    ),
    discordPlaybackGraceMs: nonNegativeSeconds(
      env,
      "QUORUM_DISCORD_PLAYBACK_GRACE_MS",
      DEFAULTS.discordPlaybackGraceMs,
      "milliseconds",
    ),
    transcribeTimeoutMs: positiveInt(
      env,
      "QUORUM_TRANSCRIBE_TIMEOUT_MS",
      DEFAULTS.transcribeTimeoutMs,
    ),
    transcribeMaxAttempts: positiveInt(
      env,
      "QUORUM_TRANSCRIBE_MAX_ATTEMPTS",
      DEFAULTS.transcribeMaxAttempts,
    ),
    transcribeBackoffBaseMs: positiveInt(
      env,
      "QUORUM_TRANSCRIBE_BACKOFF_BASE_MS",
      DEFAULTS.transcribeBackoffBaseMs,
    ),
    transcribeBackoffMaxMs: positiveInt(
      env,
      "QUORUM_TRANSCRIBE_BACKOFF_MAX_MS",
      DEFAULTS.transcribeBackoffMaxMs,
    ),
    companionMaxChunkBytes: positiveInt(
      env,
      "QUORUM_COMPANION_MAX_CHUNK_BYTES",
      DEFAULTS.companionMaxChunkBytes,
    ),
    companionSilenceMs: positiveInt(
      env,
      "QUORUM_COMPANION_SILENCE_MS",
      DEFAULTS.companionSilenceMs,
    ),
    companionEarlyMs: nonNegativeInt(env, "QUORUM_COMPANION_EARLY_MS", DEFAULTS.companionEarlyMs),
    companionMinSpeechMs: positiveInt(
      env,
      "QUORUM_COMPANION_MIN_SPEECH_MS",
      DEFAULTS.companionMinSpeechMs,
    ),
    companionMaxSegmentS: positiveInt(
      env,
      "QUORUM_COMPANION_MAX_SEGMENT_S",
      DEFAULTS.companionMaxSegmentS,
    ),
    companionVadThreshold: positiveInt(
      env,
      "QUORUM_COMPANION_VAD_THRESHOLD",
      DEFAULTS.companionVadThreshold,
    ),
    companionTranscribeBacklogMax: positiveInt(
      env,
      "QUORUM_COMPANION_TRANSCRIBE_BACKLOG_MAX",
      DEFAULTS.companionTranscribeBacklogMax,
    ),
    companionOutboxMax: positiveInt(
      env,
      "QUORUM_COMPANION_OUTBOX_MAX",
      DEFAULTS.companionOutboxMax,
    ),
    companionConnectedMs: positiveInt(
      env,
      "QUORUM_COMPANION_CONNECTED_MS",
      DEFAULTS.companionConnectedMs,
    ),
    companionToneTtlMs: positiveInt(
      env,
      "QUORUM_COMPANION_TONE_TTL_MS",
      DEFAULTS.companionToneTtlMs,
    ),
    companionWatchdogS: nonNegativeInt(
      env,
      "QUORUM_COMPANION_WATCHDOG_S",
      DEFAULTS.companionWatchdogS,
    ),
    bargeIn: bool(env, "QUORUM_BARGE_IN"),
    companionTextSegments: bool(env, "QUORUM_COMPANION_TEXT_SEGMENTS"),
    scheduleMaxPending: positiveInt(
      env,
      "QUORUM_SCHEDULE_MAX_PENDING",
      DEFAULTS.scheduleMaxPending,
    ),
    maxMeetings: positiveInt(env, "QUORUM_MAX_MEETINGS", DEFAULTS.maxMeetings),
    metricsWatchS: nonNegativeSeconds(env, "QUORUM_METRICS_WATCH_S", DEFAULTS.metricsWatchS),
    ...loadEgress(env),
    logLevel: parseLevel(optional(env, "QUORUM_LOG_LEVEL")),
  };
}

/**
 * Reads a secret from a file hive wrote, trimming the trailing newline, and registers it with the
 * logger's redaction list. Throws platform_unavailable when the file is unset, missing or empty.
 */
export function readSecretFile(path: string | undefined, what: string): string {
  if (!path) {
    throw new QuorumError("platform_unavailable", `${what} is not configured`);
  }
  let value: string;
  try {
    value = readFileSync(path, "utf8").trim();
  } catch {
    throw new QuorumError("platform_unavailable", `${what} file cannot be read`);
  }
  if (!value) {
    throw new QuorumError("platform_unavailable", `${what} file is empty`);
  }
  addSecret(value);
  return value;
}
