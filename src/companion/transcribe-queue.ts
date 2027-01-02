/** The per-meeting transcription queue: serialized transcription, a capped backlog, a bounded drain. */

import type { Logger } from "../log.js";
import type { Meeting } from "../meeting.js";
import type { Metrics } from "../metrics.js";
import { waitUpTo } from "../sleep.js";
import type { CompanionChannel } from "./types.js";

/** What the queue needs beyond its cap: where to warn and what to count dropped segments in. */
export interface TranscribeQueueOptions {
  log: Logger;
  metrics?: Metrics | undefined;
}

/**
 * One utterance at a time, per meeting, so companion segments keep their spoken order. A
 * transcription outage must not grow this without bound (#579), so the backlog is capped
 * (QUORUM_COMPANION_TRANSCRIBE_BACKLOG_MAX): an utterance that arrives over cap is dropped,
 * counted in `quorum_transcript_segments_dropped_total{adapter="companion"}` and warned about,
 * because queueing it would only grow the heap and delay leave. Leave waits for the chain at most
 * QUORUM_LEAVE_DRAIN_TIMEOUT_MS (drain): on timeout what is still queued is skipped, counted and
 * warned about, like the Discord and Vexa adapters.
 */
export class TranscribeQueue {
  private chain: Promise<void> = Promise.resolve();
  /** Utterances queued on the chain and not yet settled. */
  private pending = 0;
  /** Set once leave gave up waiting: what is still queued is skipped. */
  private closed = false;
  /** Utterances dropped because the backlog was full, for the warn's running total. */
  private backlogDropped = 0;

  constructor(
    /** Most utterances that may wait for transcription (QUORUM_COMPANION_TRANSCRIBE_BACKLOG_MAX). */
    readonly max: number,
    private readonly opts: TranscribeQueueOptions,
  ) {}

  /** Queues one utterance's transcription; an over-cap utterance is dropped, never transcribed. */
  add(meeting: Meeting, channel: CompanionChannel, transcribe: () => Promise<void>): void {
    if (this.pending >= this.max) {
      this.backlogDropped += 1;
      this.opts.metrics?.segmentDropped("companion");
      this.opts.log.warn("companion: transcription backlog full; segment dropped", {
        meeting_id: meeting.id,
        channel,
        backlog_max: this.max,
        dropped_total: this.backlogDropped,
      });
      return;
    }
    this.pending += 1;
    this.chain = this.chain
      .then(() => {
        if (this.closed) {
          return;
        }
        return transcribe();
      })
      .finally(() => {
        this.pending -= 1;
      });
  }

  /**
   * Waits at most `timeoutMs` (QUORUM_LEAVE_DRAIN_TIMEOUT_MS) for the queued transcriptions to
   * settle. On timeout what is still queued is skipped (the queue is closed), each dropped
   * utterance counted, and one warn written naming the meeting.
   */
  async drain(timeoutMs: number, meeting: Meeting): Promise<void> {
    if (await waitUpTo(this.chain, timeoutMs)) {
      return;
    }
    const dropped = this.pending;
    this.closed = true;
    for (let i = 0; i < dropped; i++) {
      this.opts.metrics?.segmentDropped("companion");
    }
    this.opts.log.warn("leave did not wait for pending transcription to finish", {
      meeting_id: meeting.id,
      platform: meeting.platform,
      waited_ms: timeoutMs,
      dropped,
    });
  }
}
