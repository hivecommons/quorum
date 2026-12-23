import type { Config } from "../config.js";
import type { Logger } from "../log.js";
import type { Registry } from "../meeting.js";
import type { Metrics } from "../metrics.js";
import type { Transcriber } from "../transcribe.js";
import type { TtsClient } from "../tts.js";
import type { AudioPlayerLike, ChannelLike, DiscordRuntime, VoiceConnectionLike } from "./types.js";

/**
 * Units every Discord adapter module shares, split out of adapter.ts (#338): the per-meeting
 * state shape (`Live` and its queues), the slash-command metadata, the Discord protocol
 * constants (permission bits, close codes, interaction flags, timing windows), and the small
 * helpers and error types the adapter, playback and listening code all use.
 */

/** Milliseconds per second, for every timeout and window the adapter family measures. */
export const MS_PER_S = 1000;
/** Gateway close code for a privileged intent the application has not enabled. */
export const DISALLOWED_INTENTS_CLOSE = 4014;
/** Discord interaction flag for a reply only the invoking user sees. */
export const EPHEMERAL = 64;
/** How long a dropped voice connection may take to recover before the meeting ends. */
export const RECONNECT_GRACE_MS = 5000;

/**
 * Discord permission bits (discord.js PermissionFlagsBits) the bot needs in a voice channel,
 * named the way the server settings name them so the owner can grant exactly what is missing.
 */
export const PERMISSION_ADMINISTRATOR = 1n << 3n;
export const VOICE_PERMISSIONS: ReadonlyArray<readonly [bigint, string]> = [
  [1n << 10n, "View Channel"],
  [1n << 20n, "Connect"],
];
export const SPEAK_PERMISSION: readonly [bigint, string] = [1n << 21n, "Speak"];

/**
 * The slash command members use to ask for the bot, named by QUORUM_DISCORD_COMMAND_NAME
 * (default `hive`) so a deployment other than hive's registers its own name.
 */
export function discordCommand(name: string): {
  name: string;
  description: string;
  options: Array<{ type: number; name: string; description: string }>;
} {
  return {
    name,
    description: `Ask ${name} to take notes in your voice channel`,
    options: [
      { type: 1, name: "join", description: `Ask ${name} to join your current voice channel` },
      { type: 1, name: "leave", description: `Make ${name} leave the voice channel` },
    ],
  };
}

/** The command as hive's deployments register it (the default name). */
export const HIVE_COMMAND = discordCommand("hive");

/** "hive" -> "Hive", for a reply that starts with the bot's command name. */
export function capitalized(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Thrown inside a line's synthesis chain when a barge-in dropped the line; not a failure. */
export class SpeechCancelled extends Error {}

/** Thrown by the login path when Discord closed the gateway for a privileged intent. */
export class DisallowedIntentsError extends Error {}

/** Whether a login failure means Discord refused the privileged MessageContent intent. */
export function isDisallowedIntents(err: unknown): boolean {
  if (err instanceof DisallowedIntentsError) return true;
  const e = err as { code?: unknown; message?: unknown } | null;
  return (
    e?.code === DISALLOWED_INTENTS_CLOSE ||
    e?.code === "DisallowedIntents" ||
    /disallowed intents|privileged intent/i.test(String(e?.message ?? ""))
  );
}

/**
 * The display name of a member, preferring what the server shows, then the global name, then the
 * username, and falling back to `user <id>` when Discord reported none.
 */
export function nameOf(
  member:
    { displayName?: string; user?: { username?: string; globalName?: string | null } } | undefined,
  id: string,
): string {
  return member?.displayName || member?.user?.globalName || member?.user?.username || `user ${id}`;
}

/** One sentence's clip waiting to play, tagged with the `say` line it belongs to. */
export interface QueuedClip {
  line: number;
  pcm: Promise<Buffer | undefined>;
}

export interface PendingSegment {
  samples: Int16Array;
  startMs: number;
  endMs: number;
}

export interface SpeakerQueue {
  pending: PendingSegment[];
  running: boolean;
}

/**
 * One live meeting's Discord state. The playback code owns the player, clip queue and speech
 * generation counters; the listening code owns the per-speaker streams and transcription queues;
 * the adapter owns the connection and its watchdog.
 */
export interface Live {
  connection: VoiceConnectionLike;
  channel: ChannelLike;
  joinedAt: number;
  listening: Set<string>;
  names: Map<string, string>;
  /** Present when QUORUM_TTS_URL is set: plays queued speech into the channel. */
  player: AudioPlayerLike | undefined;
  /** Clips in `say` order; each resolves to 48 kHz stereo PCM, or undefined if synthesis failed. */
  clips: QueuedClip[];
  playing: boolean;
  /**
   * Bumped by barge-in (cutSpeech): a line said under an older value was cancelled, and a
   * playback loop of an older generation does not play its next clip.
   */
  speechGen: number;
  /** Last line number a `say` took; the clips of one line share it. */
  lineSeq: number;
  /** The line whose clip the drain took off the queue (waiting for it or playing it). */
  currentLine: number | undefined;
  /** The listening tone is playing now; a `say` cuts it and a second tone is dropped. */
  toning: boolean;
  /** Settles when the queued speech has all played; undefined before the first clip. */
  drained?: Promise<void>;
  /** Per speaker: segments waiting for transcription, and whether one is being transcribed. */
  stt: Map<string, SpeakerQueue>;
  /** Voice watchdog interval; undefined while the watchdog is off or a rejoin is in flight. */
  watchdog?: NodeJS.Timeout;
  /** When the connection was first seen not Ready; undefined while it is Ready. */
  unreadySince?: number;
  /** The watchdog already rejoined this meeting once; a second dead connection fails it. */
  rejoined: boolean;
  /** A watchdog rejoin is tearing the old connection down; its state changes are ignored. */
  rejoining: boolean;
}

export interface DiscordAdapterOptions {
  runtime: DiscordRuntime;
  registry: Registry;
  log: Logger;
  config: Config;
  transcriber: Transcriber | undefined;
  tts?: TtsClient | undefined;
  metrics?: Metrics | undefined;
  now?: () => number;
}
