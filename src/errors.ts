/** Error codes defined by docs/contract.md section 1. */
export const ERROR_CODES = [
  "invalid_argument",
  "not_found",
  "platform_unavailable",
  "blocked",
  "lobby_timeout",
  "not_live",
  "rate_limited",
  "upstream_error",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * The alternative a meeting that would not take the bot names in its error and state event
 * (#236): a `blocked` or `lobby_timeout` join is not a dead end, because the companion
 * platform joins no bot at all — a person already in the meeting runs the desktop companion
 * and their own meeting client audio is captured instead. The tool errors and the state events
 * that carry those reasons both point at it, so a client can offer the path.
 */
const COMPANION_FALLBACK =
  'the companion platform can join it without a bot: meeting.join with platform "companion" ' +
  "captures a person's own meeting client audio after their consent prompt " +
  '(docs/contract.md, "Companion audio")';

/** Why a lobby wait ends the meeting: nobody admitted the bot from the lobby in time. */
const LOBBY_TIMEOUT_WHY = "nobody admitted the bot from the lobby in time";

/** The message of a `blocked` error or state event: the platform refused the guest bot. */
export const BLOCKED_MESSAGE = `the meeting refused the bot; ${COMPANION_FALLBACK}`;

/** The message of a `lobby_timeout` error or state event. */
export const LOBBY_TIMEOUT_MESSAGE = `${LOBBY_TIMEOUT_WHY}; ${COMPANION_FALLBACK}`;

/** A failure that maps one to one onto a contract error result. */
export class QuorumError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "QuorumError";
    this.code = code;
  }
}

export type ToolSuccess<T extends object> = { ok: true } & T;
export interface ToolFailure {
  ok: false;
  error: { code: ErrorCode; message: string };
}
export type ToolResult<T extends object = object> = ToolSuccess<T> | ToolFailure;

export function success<T extends object>(value: T): ToolSuccess<T> {
  return { ok: true, ...value };
}

export function failure(code: ErrorCode, message: string): ToolFailure {
  return { ok: false, error: { code, message } };
}

/**
 * What went wrong, in words, for a log line or a tool error; never empty. Node rejects a connection
 * that failed on every address of a host with an AggregateError whose own message is empty: the
 * reasons are in `errors`, so those are listed.
 */
export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err) || "unknown error";
  if (err.message) return err.message;
  const inner = err instanceof AggregateError ? err.errors : err.cause ? [err.cause] : [];
  const reasons = [...new Set(inner.map(errorText))].join("; ");
  return reasons || (err as NodeJS.ErrnoException).code || err.name || "unknown error";
}

/** Converts anything thrown into a contract error result; unknown errors become upstream_error. */
export function toFailure(err: unknown): ToolFailure {
  if (err instanceof QuorumError) {
    return failure(err.code, err.message);
  }
  return failure("upstream_error", errorText(err));
}
