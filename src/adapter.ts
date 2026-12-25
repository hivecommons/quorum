import type { Meeting } from "./meeting.js";

/** What a platform must provide; the tool layer does validation and state checks first. */
export interface PlatformAdapter {
  /** Starts joining; resolves once the platform accepted the request (state may still be joining). */
  join(meeting: Meeting, args: JoinArgs): Promise<void>;
  leave(meeting: Meeting): Promise<void>;
  /** Refreshes meeting state and participants from the platform when the live feed may be stale. */
  refresh(meeting: Meeting): Promise<void>;
  /**
   * Posts a line. With `confirm`, resolves only once the platform reports the line in the meeting
   * (`confirmed`), throws when it reports the send failed, and answers `unconfirmed` when it gave no
   * verdict in time. Without it, `confirmed` means the platform's send call itself delivered the
   * line (Discord) and `unconfirmed` that it only accepted it (Vexa).
   */
  chat(meeting: Meeting, text: string, opts?: ChatOptions): Promise<ChatOutcome>;
  /**
   * Edits a line `chat` posted, when the platform supports it (`chat.edit`). Optional: a platform
   * that cannot edit leaves it out, and the tool answers `platform_unavailable`.
   */
  edit?(meeting: Meeting, messageId: string, text: string): Promise<void>;
  /**
   * Speaks a line. Lines of one meeting play one after another, never over each other. Resolves
   * with the clip's real length when the platform reports it; throws when the platform reports
   * the line could not be spoken (for example a muted microphone). With `confirm: false` it
   * resolves as soon as the line is on its way - the platform accepted it for playback (Vexa),
   * or the sentences are queued for synthesis (Discord, companion) - so a caller streaming a
   * reply sentence by sentence never waits for speech it has already queued; playback still
   * runs in order and meeting.leave still drains what is queued.
   */
  say(meeting: Meeting, text: string, opts?: SayOptions): Promise<SayOutcome>;
  /**
   * Gets fixed lines ready to be spoken without a wait (say.prewarm). Returns how many pieces were
   * queued for synthesis; a platform that cannot prepare speech leaves this out.
   */
  prewarm?(meeting: Meeting, lines: string[]): Promise<number>;
  /**
   * Plays the listening tone (say.tone): a short chime, not speech. Resolves true when the bot was
   * asked to play it, false when it was dropped on purpose (a line is being spoken, or the
   * meeting has no voice). It never waits for the sound and never queues behind speech; a
   * platform without it leaves this out.
   */
  tone?(meeting: Meeting): Promise<boolean>;
  /**
   * Barge-in (say.cancel): a person started talking, so stop speaking. Stops the line playing now
   * and drops lines queued but not yet started; each `say` it cut short resolves with
   * `cancelled: true` instead of failing. Returns how many lines were cancelled (0 when nothing
   * was being said). The trigger for a turn detector; a platform that cannot stop its speech
   * leaves this out.
   */
  cancelSpeech?(meeting: Meeting): Promise<number>;
  /**
   * Erases the transcript upstream (quorum clears its own buffer afterwards). Must leave a live
   * meeting terminal (state `ended`): meeting.delete forgets the meeting right after this, so the
   * terminal `state` event this raises is the only signal a consumer on the shared /events stream
   * ever gets that the meeting is gone.
   */
  erase(meeting: Meeting): Promise<void>;
}

export interface SayOutcome {
  /** The spoken clip's real length, when the platform knows it. */
  durationMs?: number;
  /** From the say request to the first audio handed to playback, when the platform knows it. */
  firstAudioMs?: number;
  /** Time spent synthesizing before the first audio; 0 when it came from the cache. */
  synthMs?: number;
  /** Every piece of the line came from the clip cache. */
  cached?: boolean;
  /**
   * The line was cut short or never started because a person started talking (QUORUM_BARGE_IN or
   * say.cancel, see cancelSpeech). It is a successful
   * outcome, not an error: the caller may treat it as spoken or not, as it prefers.
   */
  cancelled?: boolean;
}

export interface ChatOptions {
  confirm?: boolean;
}

/** Like ChatOptions: `confirm` (default true) waits for the line to be spoken. */
export interface SayOptions {
  confirm?: boolean;
}

/** Whether a chat line is known to be in the meeting (docs/contract.md, chat.post). */
export type ChatDelivery = "confirmed" | "unconfirmed";

/** What one chat send did: the delivery verdict and, when the platform gives one, the message id. */
export interface ChatOutcome {
  delivery: ChatDelivery;
  /**
   * The platform's id for the posted line, when it has one (Discord). A caller that needs to edit
   * the line later (a live progress line) passes it to `chat.edit`; platforms without one leave it
   * out.
   */
  messageId?: string;
}

export interface JoinArgs {
  url?: string;
  displayName: string;
  voice: boolean;
  voiceId?: string;
  passcode?: string;
  meetingUrl?: string;
  teamsBaseHost?: string;
  /** Companion meetings: the name the `mic` channel's segments are attributed to. */
  hostName?: string;
  /**
   * Companion meetings: the person running the companion allowed spoken replies for this meeting,
   * so `say` is synthesized and handed to the companion to play. Off by default.
   */
  speechAllowed?: boolean;
}
