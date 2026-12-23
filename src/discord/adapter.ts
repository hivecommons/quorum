import type { ChatOutcome, JoinArgs, PlatformAdapter, SayOptions, SayOutcome } from "../adapter.js";
import type { Config } from "../config.js";
import { QuorumError } from "../errors.js";
import type { Logger } from "../log.js";
import type { Metrics } from "../metrics.js";
import { Meeting, type Person, type Registry, transcriptEvictLogger } from "../meeting.js";
import { waitUpTo } from "../sleep.js";
import { Readable } from "node:stream";
import {
  encodeWav,
  OPUS_FRAME_MS,
  OPUS_FRAME_SAMPLES,
  concatSamples,
  pcmFrames,
  PLAYBACK_BYTES_PER_S,
  samplesMs,
  toMono16k,
  trimSilence,
  upsampleToStereo48k,
  Utterance,
} from "../audio.js";
import { loadRnnoise, RnnoiseFilter, SpeechFilter, type DenoiseFactory } from "./noise.js";
import { SpeechSynth, splitSentences } from "./speech.js";
import { renderListeningTone } from "../tone.js";
import { nameHints, type Transcriber } from "../transcribe.js";
import type { TtsClient } from "../tts.js";
import type {
  AudioPlayerLike,
  ChannelLike,
  ClientLike,
  DiscordRuntime,
  GuildLike,
  InteractionLike,
  MessageLike,
  VoiceConnectionLike,
  VoiceStateLike,
} from "./types.js";

/**
 * Discord voice through `@discordjs/voice` (DAVE end-to-end encryption via @snazzah/davey).
 * Each speaking user's Opus stream is decoded, cut at silence, sent to the shared Whisper
 * service and emitted as a final segment attributed to that Discord user. Typed lines in the voice
 * channel's built-in text chat become chat events; `say` is synthesized by the shared Kokoro TTS
 * service and played into the channel, one clip after another.
 *
 * A voice connection can die without a single event (a reconnect that was signalled but never
 * completed). The watchdog (QUORUM_DISCORD_AUDIO_WATCHDOG_S) polls the connection's status: Ready
 * is healthy however quiet the room, while a connection not Ready for the whole window is dead -
 * it warns, rejoins the channel once, and fails the meeting as audio_connection_lost when that
 * does not bring it back, so hive can surface it and re-invite.
 *
 * The gateway connection itself is watched too: every shard disconnect, reconnect, resume and
 * client error is logged, and a loss that outlives discord.js's own reconnect past
 * QUORUM_DISCORD_GATEWAY_GRACE_S drops `connected()` (so quorum_adapter_connected stops
 * reporting 1 while the bot is deaf and mute in every guild) until the gateway comes back.
 */

const MS_PER_S = 1000;
/** Discord interaction flag for a reply only the invoking user sees. */
const EPHEMERAL = 64;
/** How long a dropped voice connection may take to recover before the meeting ends. */
const RECONNECT_GRACE_MS = 5000;
/** Extra time a clip may take past its own length before the queue moves on regardless. */
const PLAYBACK_GRACE_MS = 5000;
/** Gateway close code for a privileged intent the application has not enabled. */
const DISALLOWED_INTENTS_CLOSE = 4014;
/**
 * Undecodable packets one speaker stream may drop within DECODE_DROP_WINDOW_MS before the loss
 * is promoted to a warn line: sustained loss must be visible at the default log level, without
 * a warn line per packet (each drop still counts in quorum_audio_packets_dropped_total).
 */
const DECODE_DROP_WARN_THRESHOLD = 10;
/** Window the undecodable-packet warn threshold is measured over, per speaker stream. */
const DECODE_DROP_WINDOW_MS = 60_000;

/**
 * Discord permission bits (discord.js PermissionFlagsBits) the bot needs in a voice channel,
 * named the way the server settings name them so the owner can grant exactly what is missing.
 */
const PERMISSION_ADMINISTRATOR = 1n << 3n;
const VOICE_PERMISSIONS: ReadonlyArray<readonly [bigint, string]> = [
  [1n << 10n, "View Channel"],
  [1n << 20n, "Connect"],
];
const SPEAK_PERMISSION: readonly [bigint, string] = [1n << 21n, "Speak"];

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
function capitalized(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

interface Live {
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

/** One sentence's clip waiting to play, tagged with the `say` line it belongs to. */
interface QueuedClip {
  line: number;
  pcm: Promise<Buffer | undefined>;
}

interface PendingSegment {
  samples: Int16Array;
  startMs: number;
  endMs: number;
}

interface SpeakerQueue {
  pending: PendingSegment[];
  running: boolean;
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

class DisallowedIntentsError extends Error {}

/** Thrown inside a line's synthesis chain when a barge-in dropped the line; not a failure. */
class SpeechCancelled extends Error {}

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

function nameOf(
  member:
    { displayName?: string; user?: { username?: string; globalName?: string | null } } | undefined,
  id: string,
): string {
  return member?.displayName || member?.user?.globalName || member?.user?.username || `user ${id}`;
}

export class DiscordAdapter implements PlatformAdapter {
  private client: ClientLike;
  private readonly live = new Map<string, Live>();
  /** Meetings with a join or watchdog rejoin in flight; they hold their guild until it settles. */
  private readonly joining = new Set<Meeting>();
  private readonly requestTimers = new Map<string, NodeJS.Timeout>();
  private ready = false;
  /** Set when the grace timer flipped `ready` off; a gateway that comes back flips it on. */
  private gatewayDropped = false;
  /** Fires when the gateway has been lost longer than QUORUM_DISCORD_GATEWAY_GRACE_S. */
  private gatewayTimer?: NodeJS.Timeout;
  private readonly now: () => number;
  /** Synthesis with the clip cache, shared by every meeting; undefined without QUORUM_TTS_URL. */
  private readonly synth: SpeechSynth | undefined;
  /** The rendered listening tone (24 kHz mono), made on first use. */
  private toneClip: Buffer | undefined;
  /** RNNoise engine when QUORUM_NOISE_SUPPRESSION=rnnoise (the default) and it loads. */
  private rnnoise: DenoiseFactory | undefined;
  /** Distinguishes each voice connection this adapter opens; see nextVoiceGroup. */
  private joinSeq = 0;
  /** The registered slash command (QUORUM_DISCORD_COMMAND_NAME). */
  private readonly command: ReturnType<typeof discordCommand>;

  constructor(private readonly opts: DiscordAdapterOptions) {
    this.command = discordCommand(opts.config.discordCommandName);
    this.client = opts.runtime.createClient({ messageContent: true });
    this.now = opts.now ?? Date.now;
    this.synth = opts.tts ? new SpeechSynth(opts.tts, opts.config.ttsCacheMaxBytes) : undefined;
  }

  get isReady(): boolean {
    return this.ready;
  }

  /**
   * For quorum_adapter_connected: the gateway login finished and the gateway has not been lost
   * past the grace period (a loss within it, or one that recovered, keeps the gauge up).
   */
  connected(): boolean {
    return this.ready;
  }

  /**
   * Logs in and registers the slash command (QUORUM_DISCORD_COMMAND_NAME, default /hive).
   * Resolves once the client is ready. Typed chat needs the privileged MessageContent intent;
   * when Discord refuses it, quorum logs that once and logs in again without it, so voice keeps
   * working and only typed chat is lost.
   */
  async start(token: string): Promise<void> {
    try {
      await this.connect(token);
    } catch (err) {
      if (!isDisallowedIntents(err)) throw err;
      this.opts.log.warn(
        "discord: the MessageContent intent is not enabled for this bot; typed chat is off. " +
          "Enable it under Bot > Privileged Gateway Intents in the Discord developer portal.",
      );
      await this.client.destroy();
      this.client = this.opts.runtime.createClient({ messageContent: false });
      await this.connect(token);
    }
    if (this.opts.config.noiseSuppression === "rnnoise") {
      // A load failure falls back to the energy gate rather than failing Discord.
      const load = this.opts.runtime.loadDenoiser ?? loadRnnoise;
      this.rnnoise = await load(this.opts.log);
    }
    this.ready = true;
    await this.registerCommands();
    this.opts.log.info("discord connected", { guilds: this.client.guilds.cache.size });
  }

  private connect(token: string): Promise<void> {
    const client = this.client;
    client.on("interactionCreate", (i: InteractionLike) => {
      void this.onInteraction(i).catch((err: unknown) =>
        this.opts.log.warn("discord: interaction failed", { error: String(err) }),
      );
    });
    client.on("voiceStateUpdate", (a: VoiceStateLike, b: VoiceStateLike) =>
      this.onVoiceState(a, b),
    );
    client.on("guildCreate", (g: GuildLike) => void this.registerGuild(g));
    client.on("messageCreate", (m: MessageLike) => this.onMessage(m));
    // The gateway connection is a long-lived socket like the Vexa ws and the voice connections:
    // its loss is logged, and past the grace period it is reported through connected().
    client.on("shardDisconnect", (ev: { code?: number } | undefined, shardId: number) =>
      this.onGatewayDown(ev, shardId),
    );
    client.on("shardReconnecting", (shardId: number) =>
      this.opts.log.info("discord: gateway reconnecting", { shard: shardId }),
    );
    client.on("shardResume", (replayed: unknown, shardId: number) => {
      this.opts.log.info("discord: gateway connection resumed", {
        shard: shardId,
        replayed_events: replayed,
      });
      this.onGatewayBack(shardId);
    });
    // A session invalidated while disconnected is re-identified, not resumed: the gateway comes
    // back as a fresh ready. The login promise's own `once` resolves the first of these.
    client.on("clientReady", () => this.onGatewayBack(undefined));
    // Without this, an `error` event on the client's EventEmitter would be unhandled.
    client.on("error", (err: Error) =>
      this.opts.log.warn("discord: gateway error", { error: String(err) }),
    );
    return new Promise<void>((resolve, reject) => {
      client.once("clientReady", () => resolve());
      client.once("shardDisconnect", (ev: { code?: number } | undefined) => {
        if (ev?.code === DISALLOWED_INTENTS_CLOSE) {
          reject(new DisallowedIntentsError("Used disallowed intents"));
        }
      });
      client.login(token).catch(reject);
    });
  }

  /**
   * The gateway connection was lost. Warns at once (discord.js reconnects on its own), and when it
   * stays lost past QUORUM_DISCORD_GATEWAY_GRACE_S (0 off) flips `ready` off, so
   * quorum_adapter_connected{adapter="discord"} stops reporting 1 - and meeting.join answers
   * platform_unavailable - while the bot can serve nothing. Before the first login finishes the
   * failure belongs to the login path (the 4014 intent fallback), and each later disconnect
   * during an already-reported outage only repeats the warn.
   */
  private onGatewayDown(ev: { code?: number } | undefined, shardId: number): void {
    // Before the first login finishes, a close belongs to the login path (the 4014 intent
    // fallback), not to the gauge; after a drop past the grace, the loss is already reported.
    if (!this.ready && !this.gatewayDropped) return;
    this.opts.log.warn("discord: gateway connection lost", { shard: shardId, code: ev?.code });
    if (!this.ready) return;
    clearTimeout(this.gatewayTimer);
    const graceS = this.opts.config.discordGatewayGraceS;
    if (graceS <= 0) return;
    const timer = setTimeout(() => {
      this.gatewayTimer = undefined;
      if (!this.ready) return;
      this.ready = false;
      this.gatewayDropped = true;
      this.opts.log.warn("discord: gateway down past the grace period; reporting disconnected", {
        grace_s: graceS,
      });
    }, graceS * MS_PER_S);
    timer.unref();
    this.gatewayTimer = timer;
  }

  /**
   * The gateway is back: a resumed session or a fresh ready after re-identifying. A pending grace
   * timer is cleared, and when the loss had already dropped `ready` (and with it the connected
   * gauge) it is flipped back on.
   */
  private onGatewayBack(shardId: number | undefined): void {
    const lost = this.gatewayDropped || this.gatewayTimer !== undefined;
    clearTimeout(this.gatewayTimer);
    this.gatewayTimer = undefined;
    this.gatewayDropped = false;
    if (!lost) return;
    this.ready = true;
    this.opts.log.info("discord: gateway connection re-established", { shard: shardId });
  }

  private async registerCommands(): Promise<void> {
    const scope = this.opts.config.discordCommands;
    try {
      if (scope === "global") {
        await this.client.application?.commands.set([this.command]);
      } else if (scope === "guild") {
        await Promise.all([...this.client.guilds.cache.values()].map((g) => this.registerGuild(g)));
      }
    } catch (err) {
      this.opts.log.warn(`discord: could not register /${this.command.name}`, {
        error: String(err),
      });
    }
  }

  private async registerGuild(g: GuildLike): Promise<void> {
    if (this.opts.config.discordCommands !== "guild") {
      return;
    }
    try {
      await g.commands.set([this.command]);
    } catch (err) {
      this.opts.log.warn(`discord: could not register /${this.command.name} in a guild`, {
        guild: g.id,
        error: String(err),
      });
    }
  }

  async close(): Promise<void> {
    clearTimeout(this.gatewayTimer);
    this.gatewayTimer = undefined;
    for (const t of this.requestTimers.values()) clearTimeout(t);
    this.requestTimers.clear();
    for (const [id, l] of this.live) {
      this.clearWatchdog(l);
      this.stopSpeech(l);
      l.connection.destroy();
      this.opts.registry.get(id)?.setState("ended", "shutdown");
    }
    this.live.clear();
    await this.client.destroy();
  }

  private requireReady(): void {
    if (this.gatewayDropped) {
      throw new QuorumError("platform_unavailable", "the Discord gateway connection is down");
    }
    if (!this.ready) {
      throw new QuorumError("platform_unavailable", "discord is still connecting");
    }
    if (!this.opts.transcriber) {
      throw new QuorumError(
        "platform_unavailable",
        "QUORUM_TRANSCRIBE_URL is not set, so Discord audio cannot be transcribed",
      );
    }
  }

  /**
   * discord.js reports a channel unjoinable when the bot's own member is not cached, which would
   * read as a permission failure. Fetch it first; a failed fetch leaves the check to discord.js.
   */
  private async ensureSelfMember(guild: GuildLike): Promise<void> {
    if (!guild.members || guild.members.me) return;
    try {
      await guild.members.fetchMe();
    } catch (err) {
      this.opts.log.warn("discord: could not fetch the bot's guild member", {
        guild_id: guild.id,
        error: (err as Error).message,
      });
    }
  }

  /** The voice permissions the bot lacks in channel, by their Discord names. */
  private missingPermissions(channel: ChannelLike): string[] {
    const me = this.client.user;
    const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
    if (!perms) return [];
    if (perms.has(PERMISSION_ADMINISTRATOR, false)) return [];
    const needed = this.opts.tts ? [...VOICE_PERMISSIONS, SPEAK_PERMISSION] : VOICE_PERMISSIONS;
    return needed.filter(([bit]) => !perms.has(bit, false)).map(([, name]) => name);
  }

  /**
   * Discord gives a bot one voice state per guild: joining a second channel moves it, and tearing
   * either connection down then disconnects both. So a join for another channel of a guild this
   * bot is in, or is joining, is refused. A meeting that ended with its attempt still in flight
   * holds every channel, its own included: settling that attempt destroys its connection, which
   * would disconnect a newer one. Another adapter is another bot and is not affected.
   */
  private requireFreeGuild(meeting: Meeting): void {
    const present = [...this.live.keys()]
      .map((id) => this.opts.registry.get(id))
      .filter((m): m is Meeting => m !== undefined && !m.terminal);
    const other = [...this.joining, ...present].find(
      (m) => m.guildId === meeting.guildId && (m.terminal || m.channelId !== meeting.channelId),
    );
    if (other?.terminal) {
      throw new QuorumError(
        "blocked",
        `the bot is still dropping an earlier connection in that guild (meeting ${other.id}). ` +
          "Try again shortly",
      );
    }
    if (other) {
      throw new QuorumError(
        "blocked",
        `the bot is already in another voice channel of that guild (meeting ${other.id}). ` +
          "Leave that meeting first",
      );
    }
  }

  async join(meeting: Meeting, _args: JoinArgs): Promise<void> {
    this.requireReady();
    this.clearRequest(meeting.id);
    // Checked and claimed before the first await, so concurrent joins cannot both pass.
    this.requireFreeGuild(meeting);
    this.joining.add(meeting);
    // Out of `requested` before the first await, so a repeat join returns this meeting instead of
    // connecting it a second time.
    meeting.setState("joining");
    try {
      await this.joinChannel(meeting);
    } finally {
      this.joining.delete(meeting);
    }
  }

  private async joinChannel(meeting: Meeting): Promise<void> {
    const guildId = meeting.guildId as string;
    const channelId = meeting.channelId as string;
    let guild: GuildLike;
    let channel: ChannelLike | null;
    try {
      guild = await this.client.guilds.fetch(guildId);
      channel = await guild.channels.fetch(channelId);
    } catch {
      throw new QuorumError("not_found", "the bot cannot see that guild or channel");
    }
    if (!channel?.isVoiceBased()) {
      throw new QuorumError("invalid_argument", "channel_id is not a voice channel");
    }
    await this.ensureSelfMember(guild);
    if (channel.joinable === false) {
      const missing = this.missingPermissions(channel);
      const what = missing.length > 0 ? `: missing ${missing.join(", ")}` : "";
      this.opts.log.warn("discord: cannot join voice channel", {
        guild_id: guildId,
        channel_id: channelId,
        missing,
      });
      throw new QuorumError(
        "blocked",
        `the bot has no permission to connect to that voice channel${what}. ` +
          "Grant the bot's role View Channel, Connect and Speak on the channel (Edit Channel, Permissions)",
      );
    }
    // Left while the channel was being looked up: do not connect at all.
    if (meeting.terminal) return;
    const { voice } = this.opts.runtime;
    const connection = voice.joinVoiceChannel({
      guildId,
      channelId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: !this.opts.tts,
      group: this.nextVoiceGroup(meeting),
    });
    try {
      await voice.entersState(
        connection,
        voice.Status.Ready,
        this.opts.config.discordJoinTimeoutS * MS_PER_S,
      );
    } catch {
      connection.destroy();
      throw new QuorumError("upstream_error", "the voice connection did not become ready in time");
    }
    // Left while connecting: drop the connection before the guild is free for another channel.
    if (meeting.terminal) {
      connection.destroy();
      return;
    }
    const live: Live = {
      connection,
      channel,
      joinedAt: this.now(),
      listening: new Set(),
      names: new Map(),
      player: undefined,
      clips: [],
      playing: false,
      speechGen: 0,
      lineSeq: 0,
      currentLine: undefined,
      toning: false,
      stt: new Map(),
      rejoined: false,
      rejoining: false,
    };
    if (this.opts.tts) {
      const player = voice.createAudioPlayer();
      player.on("error", (err: Error) => {
        // Log-only by design: the player emits this off the tool-call path, so the metric is the
        // only signal that a line was cut short (the say call already answered ok).
        this.opts.metrics?.sayDeliveryFailed("playback_error");
        this.opts.log.warn("discord: speech playback failed", { error: err.message });
      });
      live.player = player;
    }
    this.live.set(meeting.id, live);
    this.wireConnection(meeting, live, connection);
    this.syncMembers(meeting, live);
    this.armWatchdog(meeting, live);
    meeting.setState("live");
  }

  /**
   * A fresh registry group for one voice connection. @discordjs/voice keys connections by guild
   * and group, defaulting every connection in the process to group "default" and handing back the
   * first live one - and with it the first connection's SSRC and single subscription. A group per
   * join keeps separate bots in one guild, or a rejoin, on connections of their own; it carries the
   * meeting id so a log line still names the meeting. It does not let one bot sit in two channels
   * of a guild (see requireFreeGuild).
   */
  private nextVoiceGroup(meeting: Meeting): string {
    this.joinSeq += 1;
    return `${meeting.id}:${this.joinSeq}`;
  }

  /** Wires a Ready connection into a live meeting: player, receiver and state changes. */
  private wireConnection(meeting: Meeting, live: Live, connection: VoiceConnectionLike): void {
    live.connection = connection;
    // Streams of the replaced connection never end; start each speaker over on the new one.
    live.listening.clear();
    if (live.player) connection.subscribe(live.player);
    connection.receiver.speaking.on("start", (userId: string) => {
      // Barge-in: a person starting to talk stops the line and drops the clips not yet played.
      // The bot's own user is skipped; Discord does not send a bot its own audio back, but the
      // check keeps a re-broadcast of it from cutting Betty off on herself.
      if (this.opts.config.bargeIn && userId !== this.client.user?.id) {
        this.cutSpeech(live);
      }
      this.listen(meeting, live, userId);
    });
    connection.on("stateChange", (_old: { status: string }, next: { status: string }) => {
      void this.onConnectionState(meeting, live, connection, next.status);
    });
  }

  private async onConnectionState(
    meeting: Meeting,
    live: Live,
    connection: VoiceConnectionLike,
    status: string,
  ): Promise<void> {
    // A replaced connection (watchdog rejoin) must not end the meeting it was retired from.
    if (live.rejoining || live.connection !== connection) return;
    const { voice } = this.opts.runtime;
    if (status === voice.Status.Destroyed) {
      this.clearWatchdog(live);
      this.stopSpeech(live);
      this.live.delete(meeting.id);
      meeting.setState("ended", "disconnected");
      return;
    }
    if (status === voice.Status.Ready) {
      live.unreadySince = undefined;
      return;
    }
    live.unreadySince ??= this.now();
    if (status !== voice.Status.Disconnected) {
      return;
    }
    try {
      await Promise.race([
        voice.entersState(live.connection, voice.Status.Signalling, RECONNECT_GRACE_MS),
        voice.entersState(live.connection, voice.Status.Connecting, RECONNECT_GRACE_MS),
      ]);
    } catch {
      // Left, closed or taken over by a watchdog rejoin during the wait: nothing to end here.
      if (this.live.get(meeting.id) !== live) return;
      if (live.rejoining || live.connection !== connection) return;
      this.clearWatchdog(live);
      this.stopSpeech(live);
      this.safeDestroy(connection);
      this.live.delete(meeting.id);
      meeting.setState("ended", "disconnected");
    }
  }

  /**
   * Arms the voice watchdog (QUORUM_DISCORD_AUDIO_WATCHDOG_S, 0 off): while the connection is
   * Ready nothing happens, however quiet the room; a connection that stays not-Ready for the
   * whole window - a reconnect that was signalled but never completed, which fires no event the
   * adapter otherwise sees - is dead, and `checkWatchdog` recovers the meeting.
   */
  private armWatchdog(meeting: Meeting, live: Live): void {
    const s = this.opts.config.discordAudioWatchdogS;
    if (live.watchdog || s <= 0) return;
    // Tick at half the window so a death is caught within one window of being observed.
    const intervalMs = Math.max(1, Math.floor((s * MS_PER_S) / 2));
    const timer = setInterval(() => this.checkWatchdog(meeting, live), intervalMs);
    timer.unref();
    live.watchdog = timer;
  }

  private clearWatchdog(live: Live): void {
    if (live.watchdog) clearInterval(live.watchdog);
    live.watchdog = undefined;
  }

  /** One watchdog tick: polls the connection's current status and reacts to a sustained death. */
  private checkWatchdog(meeting: Meeting, live: Live): void {
    if (this.live.get(meeting.id) !== live || meeting.terminal) {
      this.clearWatchdog(live);
      return;
    }
    const { voice } = this.opts.runtime;
    const status = live.connection.state.status;
    if (status === voice.Status.Ready) {
      live.unreadySince = undefined;
      return;
    }
    live.unreadySince ??= this.now();
    if (this.now() - live.unreadySince < this.opts.config.discordAudioWatchdogS * MS_PER_S) {
      return;
    }
    void this.rejoinOrFail(meeting, live, status);
  }

  /**
   * The watchdog found the voice connection dead. Warns, rejoins the same channel once, and moves
   * the meeting to failed (audio_connection_lost) when the rejoin fails or the connection dies
   * again, so hive can surface it and re-invite instead of a meeting pretending to be live.
   * Never throws.
   */
  private async rejoinOrFail(meeting: Meeting, live: Live, status: string): Promise<void> {
    this.clearWatchdog(live);
    if (this.live.get(meeting.id) !== live || meeting.terminal) return;
    const guildId = meeting.guildId;
    const channelId = meeting.channelId;
    if (!guildId || !channelId) {
      this.failAudio(meeting, live, "the meeting lost its channel");
      return;
    }
    if (live.rejoined) {
      this.failAudio(meeting, live, "the connection died again after one rejoin");
      return;
    }
    live.rejoined = true;
    this.opts.log.warn("discord: voice connection stalled; rejoining the channel", {
      guild_id: guildId,
      channel_id: channelId,
      status,
    });
    live.rejoining = true;
    this.joining.add(meeting);
    const { voice } = this.opts.runtime;
    this.safeDestroy(live.connection);
    let connection: VoiceConnectionLike | undefined;
    try {
      const guild = await this.client.guilds.fetch(guildId);
      const channel = await guild.channels.fetch(channelId);
      if (!channel?.isVoiceBased()) {
        throw new Error("the channel is no longer a voice channel");
      }
      live.channel = channel;
      connection = voice.joinVoiceChannel({
        guildId,
        channelId,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: !this.opts.tts,
        group: this.nextVoiceGroup(meeting),
      });
      await voice.entersState(
        connection,
        voice.Status.Ready,
        this.opts.config.discordJoinTimeoutS * MS_PER_S,
      );
    } catch (err) {
      this.safeDestroy(connection);
      live.rejoining = false;
      this.failAudio(meeting, live, `the rejoin failed: ${(err as Error).message}`);
      return;
    } finally {
      this.joining.delete(meeting);
    }
    // Left while rejoining: the new connection belongs to nothing.
    if (this.live.get(meeting.id) !== live) {
      this.safeDestroy(connection);
      return;
    }
    this.wireConnection(meeting, live, connection);
    live.rejoining = false;
    live.unreadySince = undefined;
    this.syncMembers(meeting, live);
    this.armWatchdog(meeting, live);
    this.opts.log.info("discord: voice connection re-established after the watchdog rejoin", {
      guild_id: guildId,
      channel_id: channelId,
    });
  }

  /** Ends the meeting as failed/audio_connection_lost and tears its connection down. */
  private failAudio(meeting: Meeting, live: Live, why: string): void {
    this.clearWatchdog(live);
    this.stopSpeech(live);
    this.live.delete(meeting.id);
    // The failed state goes on before the destroy: the connection's own Destroyed event must not
    // end the meeting as a plain disconnect instead.
    meeting.setState("failed", "audio_connection_lost");
    this.opts.log.warn("discord: meeting failed, the audio connection was lost", {
      guild_id: meeting.guildId,
      channel_id: meeting.channelId,
      detail: why,
    });
    this.safeDestroy(live.connection);
  }

  /** @discordjs/voice throws when destroying a connection twice; a retired one may be dead already. */
  private safeDestroy(connection: VoiceConnectionLike | undefined): void {
    if (!connection) return;
    try {
      connection.destroy();
    } catch {
      // already destroyed
    }
  }

  /**
   * A typed line in the voice channel's built-in text chat (it shares the voice channel's id).
   * Other channels, bots, webhooks and our own messages are ignored.
   */
  private onMessage(msg: MessageLike): void {
    if (msg.author.bot || msg.webhookId || msg.author.id === this.client.user?.id) {
      return;
    }
    for (const [id, live] of this.live) {
      if (msg.channelId !== live.channel.id) continue;
      const meeting = this.opts.registry.get(id);
      if (!meeting || meeting.terminal || msg.guildId !== meeting.guildId) continue;
      const name = nameOf(
        msg.member ?? {
          user: { username: msg.author.username, globalName: msg.author.globalName },
        },
        msg.author.id,
      );
      live.names.set(msg.author.id, name);
      meeting.addChat({
        author: { id: msg.author.id, name },
        text: msg.content,
        at: new Date(msg.createdTimestamp).toISOString(),
      });
    }
  }

  private syncMembers(meeting: Meeting, live: Live): void {
    for (const m of live.channel.members.values()) {
      // Every member is a participant except quorum itself. Another bot in the channel (another
      // agent, a simulated speaker) is someone whose speech must be attributed by name, so it is
      // not hidden behind a bot flag the way quorum's own member is.
      if (m.id === this.client.user?.id) continue;
      const name = nameOf(m, m.id);
      live.names.set(m.id, name);
      meeting.addParticipant({ id: m.id, name });
    }
  }

  private onVoiceState(before: VoiceStateLike, after: VoiceStateLike): void {
    for (const [id, live] of this.live) {
      const meeting = this.opts.registry.get(id);
      if (!meeting || after.id === this.client.user?.id) continue;
      const userId = after.id;
      if (after.channelId === live.channel.id) {
        const name = nameOf(after.member ?? undefined, userId);
        live.names.set(userId, name);
        meeting.addParticipant({ id: userId, name });
      } else if (before.channelId === live.channel.id) {
        meeting.removeParticipant(userId);
      }
    }
  }

  private speaker(live: Live, userId: string): Person {
    const cached = live.names.get(userId) ?? nameOf(live.channel.members.get(userId), userId);
    return { id: userId, name: cached };
  }

  /** Builds a filter for one speaker stream from config, with RNNoise when it is loaded. */
  private createFilter(): SpeechFilter {
    const cfg = this.opts.config;
    const denoiser =
      this.rnnoise && cfg.noiseSuppression === "rnnoise"
        ? new RnnoiseFilter(this.rnnoise)
        : undefined;
    return new SpeechFilter(
      {
        mode: cfg.noiseSuppression,
        threshold: cfg.noiseThreshold,
        hangoverMs: cfg.noiseHangoverMs,
        highpassHz: cfg.noiseHighpassHz,
        floorRatio: cfg.noiseFloorRatio,
      },
      denoiser,
      (err) => {
        this.opts.metrics?.denoiserFallback();
        this.opts.log.warn("discord: RNNoise failed; this stream falls back to the energy gate", {
          error: String(err),
        });
      },
    );
  }

  /** Subscribes to one user's audio until silence, cutting it into segments. */
  private listen(meeting: Meeting, live: Live, userId: string): void {
    if (live.listening.has(userId) || meeting.terminal) {
      return;
    }
    live.listening.add(userId);
    const { config, runtime } = this.opts;
    const stream = live.connection.receiver.subscribe(userId, {
      end: { behavior: runtime.voice.AfterSilence, duration: config.discordSilenceMs },
    });
    const decoder = runtime.createDecoder();
    const utterance = new Utterance(this.now() - live.joinedAt);
    const filter = this.createFilter();
    const statsIntervalMs = config.noiseStatsIntervalS * MS_PER_S;
    const maxMs = config.discordMaxSegmentS * MS_PER_S;
    let decodeDrops = 0;
    let decodeDropWindowStart = 0;
    stream.on("data", (packet: Buffer) => {
      try {
        const filtered = filter.process(toMono16k(decoder.decode(packet)));
        utterance.push(filtered.samples);
      } catch (err) {
        this.opts.metrics?.audioPacketDropped();
        const now = this.now();
        if (now - decodeDropWindowStart >= DECODE_DROP_WINDOW_MS) {
          decodeDropWindowStart = now;
          decodeDrops = 0;
        }
        decodeDrops += 1;
        if (decodeDrops === DECODE_DROP_WARN_THRESHOLD) {
          this.opts.log.warn("discord: dropping undecodable packets; speech is being lost", {
            speaker: userId,
            dropped: decodeDrops,
            window_s: DECODE_DROP_WINDOW_MS / MS_PER_S,
          });
        }
        this.opts.log.debug("discord: dropped an undecodable packet", { error: String(err) });
        return;
      }
      filter.stats.maybeLog(this.opts.log, userId, this.now(), statsIntervalMs);
      if (utterance.durationMs >= maxMs) {
        this.enqueueFlush(meeting, live, userId, utterance);
      }
    });
    let finished = false;
    const done = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      live.listening.delete(userId);
      decoder.delete?.();
      filter.destroy();
      filter.stats.logFinal(this.opts.log, userId);
      this.enqueueFlush(meeting, live, userId, utterance);
    };
    stream.once("end", done);
    stream.once("error", (err: Error) => {
      this.opts.log.warn("discord: audio stream error", { error: err.message });
      done();
    });
  }

  /**
   * Takes the utterance's audio now, trims its leading and trailing silence (all-quiet audio is
   * never sent), and queues it behind the speaker's earlier segments. While the service is slow,
   * a speaker's waiting segments are merged into one request (up to QUORUM_DISCORD_MAX_SEGMENT_S)
   * instead of piling up one request each, so the newest speech goes out with the backlog rather
   * than after it.
   */
  private enqueueFlush(meeting: Meeting, live: Live, userId: string, utterance: Utterance): void {
    const { config } = this.opts;
    const taken = utterance.take();
    const trimmed = trimSilence(taken.samples, config.discordVadThreshold);
    if (samplesMs(trimmed.samples) < config.discordMinSegmentMs) {
      return;
    }
    const startMs = taken.startMs + trimmed.leadMs;
    const seg = {
      samples: trimmed.samples,
      startMs,
      endMs: startMs + samplesMs(trimmed.samples),
    };
    let q = live.stt.get(userId);
    if (!q) {
      q = { pending: [], running: false };
      live.stt.set(userId, q);
    }
    q.pending.push(seg);
    if (!q.running) {
      void this.drainSpeaker(meeting, live, userId, q);
    }
  }

  private async drainSpeaker(
    meeting: Meeting,
    live: Live,
    userId: string,
    q: SpeakerQueue,
  ): Promise<void> {
    q.running = true;
    const maxMs = this.opts.config.discordMaxSegmentS * MS_PER_S;
    try {
      while (q.pending.length) {
        const batch = [q.pending.shift() as PendingSegment];
        let total = samplesMs(batch[0]?.samples ?? new Int16Array(0));
        for (let next = q.pending[0]; next; next = q.pending[0]) {
          const ms = samplesMs(next.samples);
          if (total + ms > maxMs) break;
          batch.push(q.pending.shift() as PendingSegment);
          total += ms;
        }
        if (batch.length > 1) {
          this.opts.log.info("discord: transcription backlog merged into one request", {
            segments: batch.length,
            audio_ms: Math.round(total),
          });
        }
        const first = batch[0] as PendingSegment;
        const last = batch[batch.length - 1] as PendingSegment;
        await this.flush(meeting, live, userId, {
          samples: concatSamples(batch.map((b) => b.samples)),
          startMs: first.startMs,
          endMs: last.endMs,
        });
      }
    } finally {
      q.running = false;
    }
  }

  private async flush(
    meeting: Meeting,
    live: Live,
    userId: string,
    { samples, startMs, endMs }: { samples: Int16Array; startMs: number; endMs: number },
  ): Promise<void> {
    let text: string;
    try {
      text = await (this.opts.transcriber as Transcriber).transcribe(encodeWav(samples), {
        hints: nameHints(meeting.displayName),
      });
    } catch (err) {
      this.opts.log.warn("discord: transcription failed; segment dropped", {
        meeting_id: meeting.id,
        error: String(err),
      });
      this.opts.metrics?.segmentDropped("discord");
      return;
    }
    if (meeting.terminal && !this.opts.registry.get(meeting.id)) {
      return;
    }
    meeting.addSegment({
      key: `${userId}:${Math.round(startMs)}`,
      speaker: this.speaker(live, userId),
      text,
      start: startMs / MS_PER_S,
      end: endMs / MS_PER_S,
      final: true,
    });
  }

  /**
   * Leaves once the speech already queued has played (a last "Leaving now." is heard), waiting at
   * most QUORUM_LEAVE_DRAIN_TIMEOUT_MS. The leave slash command (/hive leave by default) and a
   * delete stop at once.
   */
  async leave(meeting: Meeting): Promise<void> {
    const live = this.live.get(meeting.id);
    const waitMs = this.opts.config.leaveDrainTimeoutMs;
    if (live?.drained && waitMs > 0) {
      await waitUpTo(live.drained, waitMs);
      // The meeting may have ended while this waited (leave command, a delete, a lost connection):
      // its state and reason stand.
      if (meeting.terminal) {
        return;
      }
    }
    this.leaveWith(meeting, meeting.state === "requested" ? "declined" : "left");
  }

  private leaveWith(meeting: Meeting, reason: string): void {
    this.clearRequest(meeting.id);
    const live = this.live.get(meeting.id);
    this.live.delete(meeting.id);
    meeting.setState("ended", reason);
    if (live) this.clearWatchdog(live);
    if (live) this.stopSpeech(live);
    // During a watchdog rejoin the old connection is already destroyed.
    this.safeDestroy(live?.connection);
  }

  async refresh(meeting: Meeting): Promise<void> {
    const live = this.live.get(meeting.id);
    if (live) {
      this.syncMembers(meeting, live);
    }
  }

  /** Discord's send call answers once the message exists, so a post is always confirmed. */
  async chat(meeting: Meeting, text: string): Promise<ChatOutcome> {
    const live = this.live.get(meeting.id);
    if (!live) {
      throw new QuorumError("not_live", "the bot is not in the voice channel");
    }
    try {
      const message = (await live.channel.send(text)) as { id?: unknown } | undefined;
      const id = typeof message?.id === "string" && message.id ? message.id : undefined;
      return id ? { delivery: "confirmed", messageId: id } : { delivery: "confirmed" };
    } catch (err) {
      throw new QuorumError(
        "upstream_error",
        `discord refused the message: ${(err as Error).message}`,
      );
    }
  }

  /** Edits a line chat posted in this meeting's channel (chat.edit). */
  async edit(meeting: Meeting, messageId: string, text: string): Promise<void> {
    const live = this.live.get(meeting.id);
    if (!live) {
      throw new QuorumError("not_live", "the bot is not in the voice channel");
    }
    const messages = live.channel.messages;
    if (!messages) {
      throw new QuorumError("platform_unavailable", "this channel cannot edit a message");
    }
    try {
      await messages.edit(messageId, text);
    } catch (err) {
      throw new QuorumError(
        "upstream_error",
        `discord refused the edit: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Speaks `text` sentence by sentence, queued behind earlier lines. Sentences are synthesized one
   * after another (cached ones cost nothing) and each plays as soon as it is ready and the one
   * before it has finished, so the first sound comes after one sentence's synthesis. Resolves once
   * the first sentence is ready, so a TTS failure on it answers upstream_error; a later sentence
   * that fails is skipped and logged. `durationMs` is given when every sentence was ready by then.
   */
  async say(meeting: Meeting, text: string, opts?: SayOptions): Promise<SayOutcome> {
    const synth = this.synth;
    if (!synth) {
      throw new QuorumError(
        "platform_unavailable",
        "QUORUM_TTS_URL is not set, so the bot cannot speak on Discord",
      );
    }
    const live = this.live.get(meeting.id);
    if (!live?.player) {
      throw new QuorumError("not_live", "the bot is not in the voice channel");
    }
    const voice = meeting.voiceId ?? this.opts.config.ttsVoice;
    const startedAt = this.now();
    const generation = live.speechGen;
    live.lineSeq += 1;
    const line = live.lineSeq;
    const sentences = splitSentences(text);
    let failed = false;
    const allCached = sentences.every((sentence) => synth.has(sentence, voice));
    let after: Promise<unknown> = Promise.resolve();
    const lengths: (number | undefined)[] = sentences.map(() => undefined);
    const clips = sentences.map((sentence, i) => {
      // One request at a time, in order: the single TTS worker gives the first sentence its all.
      const clip: Promise<Buffer> = after.then(() => {
        if (failed) {
          throw new QuorumError("upstream_error", "an earlier sentence of the line failed");
        }
        if (live.speechGen !== generation) {
          // A barge-in dropped the line: the rest of it is never synthesized.
          throw new SpeechCancelled();
        }
        return synth.clip(sentence, voice).pcm.then(upsampleToStereo48k);
      });
      after = clip.then(
        (pcm) => {
          lengths[i] = pcm.length;
        },
        (err: unknown) => {
          if (err instanceof SpeechCancelled || live.speechGen !== generation) {
            // Cancelled by a barge-in, not a synthesis failure: nothing to log.
            return;
          }
          if (i === 0) {
            // Set here, ahead of the next sentence's turn, so nothing more of the line is asked for.
            failed = true;
            // A streaming say (confirm: false) never hears this failure back: count it here so a
            // line dropped before its first sentence is not indistinguishable from one spoken.
            this.opts.metrics?.sayDeliveryFailed("synthesize_skip");
          } else if (!failed) {
            this.opts.metrics?.sayDeliveryFailed("synthesize_skip");
            this.opts.log.warn("discord: a sentence could not be synthesized; skipped", {
              error: String(err),
            });
          }
        },
      );
      return clip;
    });
    for (const clip of clips) {
      live.clips.push({ line, pcm: clip.catch(() => undefined) });
    }
    this.cutTone(live);
    this.drain(meeting, live);
    if (opts?.confirm === false) {
      // Streaming: the sentences are queued in order and synthesis runs in the background, so
      // the caller can go on generating the next line; a synthesis failure of the first
      // sentence is logged by the drain path instead of thrown to this caller.
      return {};
    }
    try {
      await clips[0];
    } catch (err) {
      failed = true;
      if (live.speechGen !== generation) {
        return { cancelled: true };
      }
      throw err;
    }
    const firstAudioMs = this.now() - startedAt;
    if (live.speechGen !== generation) {
      // A barge-in stopped or dropped the line while its first sentence was being prepared.
      return { firstAudioMs, cancelled: true };
    }
    // Let sentences that were already cached settle, so a fully cached line reports its length.
    await new Promise((r) => setImmediate(r));
    const known = lengths.every((n) => n !== undefined);
    const total = lengths.reduce<number>((sum, n) => sum + (n ?? 0), 0);
    return {
      ...(known ? { durationMs: Math.round((total / PLAYBACK_BYTES_PER_S) * MS_PER_S) } : {}),
      firstAudioMs,
      synthMs: allCached ? 0 : firstAudioMs,
      cached: allCached,
    };
  }

  /**
   * Plays the listening tone into the channel at once and does not wait for it. Dropped (false)
   * when the bot cannot speak (no TTS configured, so no player) or is not in the channel, when a
   * line is queued or playing, or when a tone is already playing. A `say` that starts during the
   * tone cuts it (cutTone), so the tone never delays speech. Never throws.
   */
  async tone(meeting: Meeting): Promise<boolean> {
    const live = this.live.get(meeting.id);
    if (!live?.player || live.playing || live.clips.length > 0 || live.toning) {
      return false;
    }
    try {
      live.toning = true;
      void this.play(live, upsampleToStereo48k(this.tonePcm())).then(
        () => {
          live.toning = false;
        },
        () => {
          live.toning = false;
        },
      );
      return true;
    } catch (err) {
      live.toning = false;
      this.opts.log.warn("discord: listening tone not played", { error: String(err) });
      return false;
    }
  }

  /** The chime is rendered on first use and kept: it is the same bytes every time. */
  private tonePcm(): Buffer {
    this.toneClip ??= renderListeningTone();
    return this.toneClip;
  }

  /**
   * Stops speaking because a person started talking (QUORUM_BARGE_IN): drops the clips not yet
   * played and stops the one playing. The generation bump makes an in-flight playback loop skip
   * whatever it had already awaited, so nothing queued before the interruption is heard, and lets
   * the next `say` start a fresh drain instead of waiting on the ended one.
   */
  private cutSpeech(live: Live): void {
    if (live.clips.length === 0 && !live.playing && !live.toning) {
      return;
    }
    live.speechGen += 1;
    // Lines said before this point (queued or waiting on synthesis) settle as cancelled.
    live.currentLine = undefined;
    live.clips.length = 0;
    live.playing = false;
    live.drained = undefined;
    live.toning = false;
    live.player?.stop(true);
  }

  /** Stops a playing tone so speech starts clean; a no-op when none is playing. */
  private cutTone(live: Live): void {
    if (live.toning) {
      live.player?.stop(true);
    }
  }

  /** Synthesizes fixed lines into the clip cache in the background (say.prewarm). */
  async prewarm(meeting: Meeting, lines: string[]): Promise<number> {
    if (!this.synth) {
      return 0;
    }
    return this.synth.prewarm(lines, meeting.voiceId ?? this.opts.config.ttsVoice);
  }

  private drain(meeting: Meeting, live: Live): void {
    if (!live.playing) {
      live.playing = true;
      live.drained = this.playQueued(meeting, live);
    }
  }

  private async playQueued(meeting: Meeting, live: Live): Promise<void> {
    const gen = live.speechGen;
    try {
      for (let next = live.clips.shift(); next; next = live.clips.shift()) {
        live.currentLine = next.line;
        const pcm = await next.pcm;
        // A barge-in after this clip was awaited drops it and leaves the rest of the queue to
        // the fresh drain a later say starts; do not consume those clips here.
        if (gen !== live.speechGen) break;
        if (!pcm || this.live.get(meeting.id) !== live) continue;
        await this.play(live, pcm);
        if (gen !== live.speechGen) break;
      }
    } finally {
      // Cleared in the same tick the queue ran dry, so a say right after starts a new drain.
      // A newer generation already cleared it and owns the next drain.
      if (gen === live.speechGen) {
        live.playing = false;
        live.currentLine = undefined;
      }
    }
  }

  /** Plays one clip and resolves when the player is idle again (or a safety timeout passes). */
  private play(live: Live, pcm: Buffer): Promise<void> {
    const player = live.player as AudioPlayerLike;
    const { runtime } = this.opts;
    const frames = pcmFrames(pcm);
    const encoder = runtime.createEncoder();
    let i = 0;
    let freed = false;
    const free = (): void => {
      if (!freed) {
        freed = true;
        encoder.delete?.();
      }
    };
    // Encode lazily, one frame per read, so a long clip never blocks the event loop.
    const stream = new Readable({
      objectMode: true,
      read() {
        const frame = frames[i++];
        if (!frame) {
          free();
          this.push(null);
          return;
        }
        this.push(encoder.encode(frame, OPUS_FRAME_SAMPLES));
      },
      destroy(err, cb) {
        free();
        cb(err);
      },
    });
    return new Promise<void>((resolve) => {
      const idle = runtime.voice.PlayerIdle;
      const timer = setTimeout(done, frames.length * OPUS_FRAME_MS + PLAYBACK_GRACE_MS);
      timer.unref();
      function done(): void {
        clearTimeout(timer);
        player.off(idle, done);
        stream.destroy();
        resolve();
      }
      player.once(idle, done);
      try {
        player.play(runtime.voice.createOpusResource(stream));
      } catch (err) {
        this.opts.metrics?.sayDeliveryFailed("playback_error");
        this.opts.log.warn("discord: speech playback failed", { error: String(err) });
        done();
      }
    });
  }

  /**
   * Barge-in: a person started talking, so stop speaking. Stops the clip playing now and drops
   * every clip queued behind it (sentences not synthesized yet are never asked for); a `say`
   * still waiting for its first sentence resolves with `cancelled: true`. Returns how many lines
   * were stopped or dropped; 0 when nothing was being said. Never throws.
   */
  async cancelSpeech(meeting: Meeting): Promise<number> {
    const live = this.live.get(meeting.id);
    if (!live?.player) {
      return 0;
    }
    const lines = new Set(live.clips.map((c) => c.line));
    if (live.currentLine !== undefined) {
      lines.add(live.currentLine);
    }
    if (lines.size === 0) {
      return 0;
    }
    this.cutSpeech(live);
    this.opts.log.info("discord: speech cancelled (barge-in)", { cancelled: lines.size });
    return lines.size;
  }

  private stopSpeech(live: Live): void {
    live.clips.length = 0;
    live.player?.stop(true);
  }

  /** Discord audio and transcripts exist only in quorum's memory; leaving is all there is to do. */
  async erase(meeting: Meeting): Promise<void> {
    if (!meeting.terminal) {
      this.leaveWith(meeting, "deleted");
    }
  }

  private clearRequest(id: string): void {
    clearTimeout(this.requestTimers.get(id));
    this.requestTimers.delete(id);
  }

  private async onInteraction(i: InteractionLike): Promise<void> {
    if (!i.isChatInputCommand() || i.commandName !== this.command.name) {
      return;
    }
    const sub = i.options.getSubcommand();
    const guildId = i.guildId;
    if (!guildId) {
      await i.reply({ content: `Use /${this.command.name} in a server.`, flags: EPHEMERAL });
      return;
    }
    if (sub === "join") {
      await this.requestJoin(i, guildId);
    } else if (sub === "leave") {
      await this.commandLeave(i, guildId);
    }
  }

  private async requestJoin(i: InteractionLike, guildId: string): Promise<void> {
    const channelId = i.member?.voice?.channelId ?? null;
    if (!channelId) {
      await i.reply({
        content: `Join a voice channel first, then run /${this.command.name} join.`,
        flags: EPHEMERAL,
      });
      return;
    }
    const existing = this.opts.registry.findActive(
      (m) => m.platform === "discord" && m.guildId === guildId && m.channelId === channelId,
    );
    if (existing) {
      const what =
        existing.state === "requested" ? "is already waiting for approval" : "is already here";
      await i.reply({ content: `${capitalized(this.command.name)} ${what}.`, flags: EPHEMERAL });
      return;
    }
    const meeting: Meeting = new Meeting({
      platform: "discord",
      bufferSize: this.opts.config.transcriptBuffer,
      // The service reuses this exact meeting once the request is approved, so its overflow must
      // log like any other meeting's (#259): the shared logger keeps the line identical.
      onEvict: transcriptEvictLogger(
        this.opts.log,
        () => meeting.id,
        this.opts.config.transcriptBuffer,
      ),
    });
    meeting.guildId = guildId;
    meeting.channelId = channelId;
    const requestedBy: Person = {
      id: i.user.id,
      name: nameOf(i.member ?? undefined, i.user.id) || i.user.username,
    };
    this.opts.registry.add(meeting);
    meeting.setState("requested", undefined, {
      platform: "discord",
      guild_id: guildId,
      channel_id: channelId,
      requested_by: requestedBy,
    });
    const ttl = this.opts.config.discordRequestTtlS * MS_PER_S;
    const timer = setTimeout(() => {
      this.requestTimers.delete(meeting.id);
      if (meeting.state === "requested") meeting.setState("ended", "request_expired");
    }, ttl);
    timer.unref();
    this.requestTimers.set(meeting.id, timer);
    await i.reply({
      content: `Asked ${this.command.name} to join this voice channel. It joins once approved.`,
      flags: EPHEMERAL,
    });
  }

  private async commandLeave(i: InteractionLike, guildId: string): Promise<void> {
    const channelId = i.member?.voice?.channelId ?? null;
    const inGuild = (m: Meeting): boolean => m.platform === "discord" && m.guildId === guildId;
    const meeting =
      this.opts.registry.findActive((m) => inGuild(m) && m.channelId === channelId) ??
      this.opts.registry.findActive(inGuild);
    if (!meeting) {
      await i.reply({
        content: `${capitalized(this.command.name)} is not in a voice channel here.`,
        flags: EPHEMERAL,
      });
      return;
    }
    this.leaveWith(meeting, "leave_command");
    await i.reply({ content: `${capitalized(this.command.name)} left the voice channel.` });
  }
}
