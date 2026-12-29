import { readSecretFile } from "./config.js";
import { createLogger, type Logger } from "./log.js";
import { sleep } from "./sleep.js";
import { parseMeetingUrl, type ParsedMeeting } from "./urls.js";
import {
  buildCreateBotRequest,
  frameMeetingRef,
  frameSegments,
  mapVexaStatus,
  str,
} from "./vexa/adapter.js";
import { VexaClient, VexaHttpError, VEXA_STATUS, type VexaMeeting } from "./vexa/client.js";
import { VexaStream, type VexaFrame } from "./vexa/stream.js";

/**
 * The join probe: quorum's early warning for platform drift (the RFC's top risk). Platforms
 * change their web clients and bot joins break with no signal but the people in the meeting
 * (#99's silent Discord loss is the shape of it), and the vexa fork the hive patches is not frozen
 * either (its daily upstream sync is paused since 2026-12-27, see docs/vexa-fork-strategy.md), so
 * the bot-facing code quorum depends on can change with any new deployed build. The probe joins a
 * disposable meeting through a real Vexa deployment with the same client, URL parser and /ws
 * stream the server uses, and asserts within bounds that the bot goes live and a transcript
 * segment arrives. It is run nightly by
 * .github/workflows/quorum-join-probe.yml; see README "Join probe" and runbooks/join-probe.md.
 */

export interface ProbeTarget {
  /** The name the report uses for the meeting ("meet", "teams", "zoom"). */
  label: string;
  /** The meeting URL, parsed by the same parser `meeting.join` uses. */
  url: string;
}

export interface ProbeTargetResult {
  label: string;
  platform?: string;
  ok: boolean;
  /** Milliseconds from the join request to the bot reaching active. */
  activeMs?: number;
  /** Milliseconds from the join request to the first transcript segment. */
  segmentMs?: number;
  error?: string;
  /** A leave or transcript-delete failure that did not fail the probe. */
  cleanupError?: string;
}

export interface JoinProbeReport {
  results: ProbeTargetResult[];
  ok: boolean;
}

export interface JoinProbeOptions {
  baseUrl: string;
  apiKey: () => string;
  targets: ProbeTarget[];
  /**
   * Bound for the bot to go live, also given to Vexa as the bot's own admission bound (in ms,
   * Vexa's unit for `automatic_leave.max_wait_for_admission`) so a lobby-stuck bot leaves on its
   * own (ms; default PROBE_DEFAULTS.activeTimeoutMs).
   */
  activeTimeoutMs?: number;
  /** Bound for the first transcript segment after the bot goes live (ms). */
  segmentTimeoutMs?: number;
  log: Logger;
  fetchImpl?: typeof fetch;
}

export const PROBE_DEFAULTS = {
  activeTimeoutMs: 180_000,
  segmentTimeoutMs: 240_000,
  /** How often the waits check the watched frames. */
  pollMs: 200,
  vexaTimeoutMs: 15_000,
  wsBackoffMinMs: 1_000,
  wsBackoffMaxMs: 30_000,
} as const;

const PROBE_BOT_NAME = "quorum-join-probe";

/** Vexa statuses that end a bot for good: nothing after them can make it live. */
const ENDED_VEXA = new Set(["completed", "failed", "stopping"]);

/** True when the frame is about this meeting, routed by the adapter's shared frame-ref parser:
 * by platform and native id, else by Vexa's numeric meeting id. */
function aboutMeeting(
  frame: VexaFrame,
  platform: string,
  nativeId: string,
  vexaId: number,
): boolean {
  const ref = frameMeetingRef(frame);
  return (
    (ref.nativeId !== undefined &&
      ref.nativeId === nativeId &&
      (!ref.platform || ref.platform === platform)) ||
    (ref.vexaId !== undefined && ref.vexaId === vexaId)
  );
}

function segmentHasText(v: unknown): boolean {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as { text?: unknown }).text === "string" &&
    (v as { text: string }).text.trim() !== ""
  );
}

/** The transcript evidence the probe waits for: any segment with text, confirmed or pending. */
function carriesSegment(frame: VexaFrame): boolean {
  return frameSegments(frame).some(({ seg }) => segmentHasText(seg));
}

interface Progress {
  done?: boolean;
  fail?: string;
}

/** Checks `check` every `pollMs` until it is done or fails, or `timeoutMs` passes ("timeout"). */
async function awaitProgress(
  timeoutMs: number,
  pollMs: number,
  check: () => Progress,
): Promise<Progress | "timeout"> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = check();
    if (p.done || p.fail) {
      return p;
    }
    if (Date.now() >= deadline) {
      return "timeout";
    }
    await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
  }
}

function describeMs(ms: number | undefined): string {
  return ms === undefined ? "n/a" : `${(ms / 1000).toFixed(1)}s`;
}

async function probeTarget(
  client: VexaClient,
  stream: VexaStream,
  opts: JoinProbeOptions,
  target: ProbeTarget,
): Promise<ProbeTargetResult> {
  const activeTimeoutMs = opts.activeTimeoutMs ?? PROBE_DEFAULTS.activeTimeoutMs;
  const segmentTimeoutMs = opts.segmentTimeoutMs ?? PROBE_DEFAULTS.segmentTimeoutMs;
  const pollMs = PROBE_DEFAULTS.pollMs;
  let parsed: ParsedMeeting;
  try {
    parsed = parseMeetingUrl(target.url);
  } catch (err) {
    return {
      label: target.label,
      ok: false,
      error: `not a meeting URL: ${(err as Error).message}`,
    };
  }
  const result: ProbeTargetResult = { label: target.label, platform: parsed.platform, ok: false };
  const body = buildCreateBotRequest({
    platform: parsed.platform,
    nativeId: parsed.nativeId,
    botName: PROBE_BOT_NAME,
    lobbyTimeoutMs: activeTimeoutMs,
    ...(parsed.passcode ? { passcode: parsed.passcode } : {}),
    ...(parsed.meetingUrl ? { meetingUrl: parsed.meetingUrl } : {}),
    ...(parsed.teamsBaseHost ? { teamsBaseHost: parsed.teamsBaseHost } : {}),
  });
  const started = Date.now();
  opts.log.info("probe: joining", { target: target.label, platform: parsed.platform });
  let row: VexaMeeting;
  let retriedAfterLeftover = false;
  try {
    row = await client.createBot(body);
  } catch (err) {
    if (err instanceof VexaHttpError && err.status === VEXA_STATUS.HTTP_CONFLICT) {
      // A bot still runs for this meeting — a leftover from an earlier probe run, or the room's
      // standing occupant. Stop it and join once more before failing: an unattended nightly
      // probe must not stay red forever on its own leftover.
      opts.log.warn("probe: a bot already runs for the target; stopping it and retrying once", {
        target: target.label,
      });
      await client.stopBot(parsed.platform, parsed.nativeId).catch(() => undefined);
      try {
        row = await client.createBot(body);
        retriedAfterLeftover = true;
      } catch (retry) {
        result.error = (retry as Error).message;
        return result;
      }
    } else {
      result.error = (err as Error).message;
      return result;
    }
  }

  // The bot's current row, read the way the adapter's findRow reads it: by Vexa's numeric id,
  // else by native meeting id.
  const findRow = (): Promise<VexaMeeting | undefined> =>
    client
      .listBots(parsed.platform)
      .then(
        (rows) =>
          rows.find((r) => r.id === row.id) ??
          rows.find((r) => r.native_meeting_id === parsed.nativeId),
      )
      .catch(() => undefined);

  // What the probe has seen for this meeting. The listener is attached before subscribing, so
  // no frame between the join and the subscription is missed.
  const seen: { status?: string; segment: boolean } = { status: row.status, segment: false };
  // After a 409 retry, frames for the leftover's own shutdown (stopping/completed for the same
  // platform and native id) must not fail the retried bot: ended statuses are ignored until any
  // non-ended status arrives, which only the new bot can report — a stopped bot never moves back
  // to joining. The cost of missing a new bot that fails with no prior status frame is a timeout
  // at the active bound, the same safe (false-alarm) direction as before.
  let ignoreEnded = retriedAfterLeftover;
  const onFrame = (f: VexaFrame): void => {
    if (!aboutMeeting(f, parsed.platform, parsed.nativeId, row.id)) {
      return;
    }
    if (f.type === "meeting.status") {
      const payload = (f.payload ?? {}) as Record<string, unknown>;
      const status = str(payload.status) ?? str(f.status);
      if (status) {
        if (ignoreEnded) {
          if (ENDED_VEXA.has(status)) {
            return;
          }
          ignoreEnded = false;
        }
        seen.status = status;
      }
    } else if (carriesSegment(f)) {
      seen.segment = true;
    }
  };
  // The gateway does not replay frames a dropped /ws missed, so the probe re-reads the bot's
  // status over REST on every reconnect — the same compensation the server's adapter makes. The
  // read only ever moves the observation forward (out of a pre-live status into active or an
  // ended one): a frame that arrived after the read was taken must win, so the resync cannot
  // move it back from a definitive state. A missed transcript frame cannot be recovered this
  // way, but a room with continuous audio produces new segments; the one-shot "active" status
  // is what this resync protects.
  const resync = (): void => {
    void findRow().then((rowNow) => {
      if (rowNow?.status && seen.status !== "active" && !ENDED_VEXA.has(seen.status ?? "")) {
        seen.status = rowNow.status;
      }
    });
  };
  stream.on("frame", onFrame);
  stream.on("open", resync);
  try {
    stream.subscribe(parsed.platform, parsed.nativeId);
    const live = await awaitProgress(activeTimeoutMs, pollMs, () =>
      ENDED_VEXA.has(seen.status ?? "")
        ? { fail: `the bot ended as ${seen.status} before going live` }
        : seen.status === "active"
          ? { done: true }
          : {},
    );
    if (live === "timeout") {
      result.error = `the bot never went live within ${Math.round(activeTimeoutMs / 1000)}s (last status: ${seen.status ?? "none"})`;
      return result;
    }
    if (live.fail) {
      // Name why the bot ended, the way the adapter does: the row's completion_reason mapped
      // through mapVexaStatus gives the runbook its platform_join_refused vs lobby_timeout
      // distinction; without a readable row the raw status stands.
      const rowNow = await findRow();
      const reason = mapVexaStatus(
        seen.status ?? "",
        rowNow?.completion_reason,
        rowNow?.failure_stage,
      ).reason;
      result.error = `${live.fail}${reason ? ` (${reason})` : ""}`;
      return result;
    }
    result.activeMs = Date.now() - started;
    const segment = await awaitProgress(segmentTimeoutMs, pollMs, () =>
      seen.segment ? { done: true } : {},
    );
    if (segment === "timeout") {
      result.error = `no transcript segment within ${Math.round(segmentTimeoutMs / 1000)}s of going live (the bot was live; was anything audible in the room?)`;
      return result;
    }
    result.segmentMs = Date.now() - started;
    result.ok = true;
    return result;
  } finally {
    stream.off("frame", onFrame);
    stream.off("open", resync);
    // Leave and erase are best effort whatever happened: a probe failure must not leave a bot
    // or a transcript behind, but a cleanup hiccup is not drift, so it is reported, not fatal.
    try {
      await client.stopBot(parsed.platform, parsed.nativeId);
    } catch (err) {
      if (!(err instanceof VexaHttpError && err.status === VEXA_STATUS.HTTP_NOT_FOUND)) {
        result.cleanupError = `leave failed: ${(err as Error).message}`;
      }
    }
    try {
      await client.deleteMeeting(parsed.platform, parsed.nativeId);
    } catch (err) {
      if (!(err instanceof VexaHttpError && err.status === VEXA_STATUS.HTTP_NOT_FOUND)) {
        const what = `transcript delete failed: ${(err as Error).message}`;
        result.cleanupError = result.cleanupError ? `${result.cleanupError}; ${what}` : what;
      }
    }
  }
}

/** Joins every target in turn (one meeting at a time, so a failure isolates to its platform). */
export async function runJoinProbe(opts: JoinProbeOptions): Promise<JoinProbeReport> {
  const client = new VexaClient({
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    timeoutMs: PROBE_DEFAULTS.vexaTimeoutMs,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  const stream = new VexaStream({
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    backoffMinMs: PROBE_DEFAULTS.wsBackoffMinMs,
    backoffMaxMs: PROBE_DEFAULTS.wsBackoffMaxMs,
    log: opts.log,
  });
  const results: ProbeTargetResult[] = [];
  try {
    for (const target of opts.targets) {
      results.push(await probeTarget(client, stream, opts, target));
    }
  } finally {
    stream.stop();
  }
  return { results, ok: results.every((r) => r.ok) };
}

export interface ProbeArgs {
  baseUrl: string;
  keyFile: string;
  targets: ProbeTarget[];
  activeTimeoutS: number;
  segmentTimeoutS: number;
}

export const PROBE_USAGE = `Usage:
  quorum probe --vexa-url URL --vexa-key-file PATH --target LABEL=URL [--target ...]
               [--active-timeout-s N] [--segment-timeout-s N]

Joins each meeting through the Vexa deployment at URL, asserts the bot goes live
and a transcript segment arrives within the bounds, then leaves and deletes the
meeting's transcript. Exit 0 when every target passes, 1 when any fails, 2 on a
usage error. See README "Join probe".`;

/** Parses `quorum probe` arguments, or returns the reason they are wrong. */
export function parseProbeArgs(argv: string[]): ProbeArgs | { error: string } {
  const args: ProbeArgs = {
    baseUrl: "",
    keyFile: "",
    targets: [],
    activeTimeoutS: PROBE_DEFAULTS.activeTimeoutMs / 1000,
    segmentTimeoutS: PROBE_DEFAULTS.segmentTimeoutMs / 1000,
  };
  const take = (flag: string): string => {
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) {
      throw new Error(`${flag} needs a value`);
    }
    return v;
  };
  const seconds = (flag: string): number => {
    const v = take(flag);
    const n = Number(v);
    if (!/^\d+$/.test(v) || n <= 0) {
      throw new Error(`${flag} must be a positive number of seconds`);
    }
    return n;
  };
  let i = -1;
  try {
    while (++i < argv.length) {
      const a = argv[i];
      if (a === "--vexa-url") {
        args.baseUrl = take(a);
      } else if (a === "--vexa-key-file") {
        args.keyFile = take(a);
      } else if (a === "--target") {
        const t = take(a);
        const eq = t.indexOf("=");
        const label = t.slice(0, eq);
        const url = t.slice(eq + 1);
        if (eq < 1 || !url) {
          throw new Error(`--target needs LABEL=URL (got "${t}")`);
        }
        args.targets.push({ label, url });
      } else if (a === "--active-timeout-s") {
        args.activeTimeoutS = seconds(a);
      } else if (a === "--segment-timeout-s") {
        args.segmentTimeoutS = seconds(a);
      } else {
        throw new Error(`unknown option: ${a}`);
      }
    }
  } catch (err) {
    return { error: (err as Error).message };
  }
  if (!args.baseUrl) {
    return { error: "--vexa-url is required" };
  }
  try {
    const u = new URL(args.baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error(u.protocol);
    }
  } catch {
    return { error: `--vexa-url must be an http(s) URL (got "${args.baseUrl}")` };
  }
  if (!args.keyFile) {
    return { error: "--vexa-key-file is required" };
  }
  if (args.targets.length === 0) {
    return { error: "at least one --target LABEL=URL is required" };
  }
  return args;
}

export interface ProbeIo {
  out: (s: string) => void;
  err: (s: string) => void;
  logger?: Logger;
}

/** `quorum probe`: parses the arguments, runs the probe and writes its report. Returns the exit code. */
export async function runProbe(argv: string[], io: ProbeIo): Promise<number> {
  const args = parseProbeArgs(argv);
  if ("error" in args) {
    io.err(`quorum probe: ${args.error}\n\n${PROBE_USAGE}\n`);
    return 2;
  }
  let apiKey: string;
  try {
    apiKey = readSecretFile(args.keyFile, "the Vexa API key");
  } catch (err) {
    io.err(`quorum probe: ${(err as Error).message}\n`);
    return 2;
  }
  const report = await runJoinProbe({
    baseUrl: args.baseUrl,
    apiKey: () => apiKey,
    targets: args.targets,
    activeTimeoutMs: args.activeTimeoutS * 1000,
    segmentTimeoutMs: args.segmentTimeoutS * 1000,
    log: io.logger ?? createLogger("info"),
  });
  for (const r of report.results) {
    const where = r.platform ? ` (${r.platform})` : "";
    // The cleanup note rides both verdicts: a failed target that could not leave has a stuck bot
    // the operator needs to know about, exactly as on a passing one.
    const cleanup = r.cleanupError ? ` (cleanup: ${r.cleanupError})` : "";
    if (r.ok) {
      io.out(
        `probe ${r.label}${where}: ok - live in ${describeMs(r.activeMs)}, first segment in ${describeMs(r.segmentMs)}${cleanup}\n`,
      );
    } else {
      io.out(`probe ${r.label}${where}: FAILED - ${r.error}${cleanup}\n`);
    }
  }
  const okCount = report.results.filter((r) => r.ok).length;
  io.out(`join probe: ${okCount}/${report.results.length} targets ok\n`);
  if (!report.ok) {
    io.err("join probe failed\n");
  }
  return report.ok ? 0 : 1;
}
