import type { Config } from "../config.js";
import type { Logger } from "../log.js";
import type { Metrics } from "../metrics.js";

/** At most one dropped-tone warn per window and meeting; each names the drops since the last. */
const TONE_WARN_INTERVAL_MS = 60_000;

export interface CompanionToneOptions {
  config: Config;
  log: Logger;
  metrics?: Metrics | undefined;
}

/**
 * One meeting's listening tone on its way to the companion: at most one waits to be fetched. It is
 * counted once, `played` when an outbox fetch carries it and `dropped` when it cannot sound, so a
 * chime that stopped sounding shows in the metrics and the log. Expiry is checked on the next
 * say.tone, outbox fetch or meeting end; one still fresh when the meeting ends is not counted.
 */
export class CompanionTone {
  private askedAt: number | undefined;
  private warnAt: number | undefined;
  private unwarned = 0;

  constructor(
    private readonly meetingId: string,
    private readonly opts: CompanionToneOptions,
  ) {}

  /** Whether a tone is waiting to be fetched; see {@link expire} for a stale one. */
  get pending(): boolean {
    return this.askedAt !== undefined;
  }

  ask(now: number): void {
    this.askedAt = now;
  }

  /** Drops a waiting tone that outlived the TTL, so a late chime never plays. */
  expire(now: number): void {
    if (this.askedAt !== undefined && now - this.askedAt > this.opts.config.companionToneTtlMs) {
      this.askedAt = undefined;
      this.drop("not fetched within QUORUM_COMPANION_TONE_TTL_MS", now);
    }
  }

  /** The outbox fetch: true once for a waiting tone that is still fresh. */
  take(now: number): boolean {
    this.expire(now);
    if (this.askedAt === undefined) {
      return false;
    }
    this.askedAt = undefined;
    this.opts.metrics?.sayTone("companion", "played");
    return true;
  }

  drop(reason: string, now: number): void {
    this.opts.metrics?.sayTone("companion", "dropped");
    this.unwarned += 1;
    if (this.warnAt === undefined || now - this.warnAt >= TONE_WARN_INTERVAL_MS) {
      this.warnAt = now;
      this.opts.log.warn("companion: listening tone not played", {
        meeting_id: this.meetingId,
        reason,
        dropped: this.unwarned,
      });
      this.unwarned = 0;
    }
  }
}
