/**
 * Process-level fatal-error handlers. Under Node's default behaviour a single rejection
 * escaping a floating promise terminates the process with an unstructured stderr dump that
 * bypasses the logging pipeline, so log aggregators see the stream stop instead of a named
 * error, and the dump never passes through `redact()`. Each handler here emits exactly one
 * `log.error` line (levelled and secret-redacted like every other line) and then exits
 * non-zero so the supervisor restarts the process cleanly (#258).
 */

import type { Logger } from "./log.js";

export type FatalKind = "unhandledRejection" | "uncaughtException";

/**
 * The process events the handlers attach to. Narrowed so tests can supply a fake emitter
 * instead of the real `process`.
 */
export interface FatalEvents {
  on(event: FatalKind, listener: (reason: unknown) => void): void;
}

/** Exits the process so the supervisor restarts it; overridable in tests. */
const exitProcess = (code: number): void => process.exit(code);

/** Installs `unhandledRejection` and `uncaughtException` handlers on the given emitter. */
export function installFatalHandlers(
  log: Logger,
  options: { events?: FatalEvents; exit?: (code: number) => void } = {},
): void {
  const events = options.events ?? process;
  const exit = options.exit ?? exitProcess;
  const handler = (kind: FatalKind) => (reason: unknown): void => {
    log.error(`fatal ${kind}`, { reason: reasonText(reason) });
    exit(1);
  };
  events.on("unhandledRejection", handler("unhandledRejection"));
  events.on("uncaughtException", handler("uncaughtException"));
}

/** Errors log with their stack; anything else with its string form. */
function reasonText(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.stack ?? `${reason.name}: ${reason.message}`;
  }
  return String(reason);
}
