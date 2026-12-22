import type { Logger } from "./log.js";

/** The process surface `installProcessErrorHandlers` needs; tests pass a fake. */
export interface FatalProcess {
  on(event: "uncaughtException", listener: (err: Error) => void): unknown;
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  exit(code: number): never;
}

/** Renders an unhandled value for a log line; `JSON.stringify` would print an Error as `{}`. */
export function describeError(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? `${err.name}: ${err.message}`;
  }
  return String(err);
}

/**
 * The process-level net for failures no `catch` ever saw (#258): a floating promise rejection or
 * an uncaught exception would otherwise terminate quorum on a bare Node stderr line that bypasses
 * the structured, secret-redacting logger. Each handler emits exactly one `error` line through the
 * running server's logger (so it is levelled and redacted) and exits non-zero, letting the
 * supervisor restart the process.
 */
export function installProcessErrorHandlers(log: Logger, proc: FatalProcess = process): void {
  const fatal = (kind: "exception" | "rejection", err: unknown): void => {
    log.error(`uncaught ${kind}; exiting`, { reason: describeError(err) });
    proc.exit(1);
  };
  proc.on("uncaughtException", (err) => fatal("exception", err));
  proc.on("unhandledRejection", (reason) => fatal("rejection", reason));
}
