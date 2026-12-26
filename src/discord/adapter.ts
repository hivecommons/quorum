import type { ChatOutcome, JoinArgs, PlatformAdapter, SayOptions, SayOutcome } from "../adapter.js";
import { QuorumError } from "../errors.js";
import { Meeting, type Person, transcriptEvictLogger } from "../meeting.js";
import { waitUpTo } from "../sleep.js";
import { renderListeningTone } from "../tone.js";
import {
  cancelSpeaking,
  cutSpeech,
  playListeningTone,
  prewarmLines,
  type PlaybackContext,
  speakLine,
  stopSpeech,
} from "./playback.js";
import {
  listenTo,
  onChatMessage,
  onMemberVoiceState,
  syncMembers,
  type ListenContext,
} from "./listen.js";
import { loadRnnoise, type DenoiseFactory } from "./noise.js";
import { SpeechSynth } from "./speech.js";
import {
  capitalized,
  discordCommand,
  DisallowedIntentsError,
  DISALLOWED_INTENTS_CLOSE,
  EPHEMERAL,
  isDisallowedIntents,
  MS_PER_S,
  nameOf,
  PERMISSION_ADMINISTRATOR,
  RECONNECT_GRACE_MS,
  SPEAK_PERMISSION,
  VOICE_PERMISSIONS,
  type DiscordAdapterOptions,
  type Live,
} from "./shared.js";
import type {
  ChannelLike,
  ClientLike,
  GuildLike,
  InteractionLike,
  MessageLike,
  VoiceConnectionLike,
  VoiceStateLike,
} from "./types.js";

export { discordCommand, HIVE_COMMAND, isDisallowedIntents } from "./shared.js";
export type { DiscordAdapterOptions } from "./shared.js";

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
 *
 * The adapter is split by concern (#338): this file owns login, the gateway and the join/leave
 * lifecycle; playback.ts speaks, listen.ts transcribes, and shared.ts holds the units they share.
 * Import paths are unchanged - this module re-exports the units that moved.
 */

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
  /** The playback and listening code, operating on this adapter's state. */
  private readonly playbackCtx: PlaybackContext;
  private readonly listenCtx: ListenContext;

  constructor(private readonly opts: DiscordAdapterOptions) {
    this.command = discordCommand(opts.config.discordCommandName);
    this.client = opts.runtime.createClient({ messageContent: true });
    this.now = opts.now ?? Date.now;
    this.synth = opts.tts ? new SpeechSynth(opts.tts, opts.config.ttsCacheMaxBytes) : undefined;
    this.playbackCtx = {
      opts,
      live: this.live,
      synth: this.synth,
      now: this.now,
      tonePcm: () => this.tonePcm(),
    };
    this.listenCtx = {
      opts,
      live: this.live,
      now: this.now,
      selfId: () => this.client.user?.id,
      denoiser: () => this.rnnoise,
    };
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
      onMemberVoiceState(this.listenCtx, a, b),
    );
    client.on("guildCreate", (g: GuildLike) => void this.registerGuild(g));
    client.on("messageCreate", (m: MessageLike) => onChatMessage(this.listenCtx, m));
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
      stopSpeech(l);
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
    syncMembers(this.listenCtx, meeting, live);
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
        cutSpeech(live);
      }
      listenTo(this.listenCtx, meeting, live, userId);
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
      stopSpeech(live);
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
      stopSpeech(live);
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
    this.opts.metrics?.discordVoiceRejoin();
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
    syncMembers(this.listenCtx, meeting, live);
    this.armWatchdog(meeting, live);
    this.opts.log.info("discord: voice connection re-established after the watchdog rejoin", {
      guild_id: guildId,
      channel_id: channelId,
    });
  }

  /** Ends the meeting as failed/audio_connection_lost and tears its connection down. */
  private failAudio(meeting: Meeting, live: Live, why: string): void {
    this.opts.metrics?.discordVoiceFailure();
    this.clearWatchdog(live);
    stopSpeech(live);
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
   * Leaves once the speech already queued has played (a last "Leaving now." is heard), waiting at
   * most QUORUM_LEAVE_DRAIN_TIMEOUT_MS. The leave slash command (/hive leave by default) and a
   * delete stop at once.
   */
  async leave(meeting: Meeting): Promise<void> {
    const live = this.live.get(meeting.id);
    const waitMs = this.opts.config.leaveDrainTimeoutMs;
    if (live?.drained && waitMs > 0) {
      if (!(await waitUpTo(live.drained, waitMs))) {
        this.opts.log.warn("leave did not wait for pending speech or chat to finish", {
          meeting_id: meeting.id,
          platform: meeting.platform,
          waited_ms: waitMs,
        });
      }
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
    if (live) stopSpeech(live);
    // During a watchdog rejoin the old connection is already destroyed.
    this.safeDestroy(live?.connection);
  }

  async refresh(meeting: Meeting): Promise<void> {
    const live = this.live.get(meeting.id);
    if (live) {
      syncMembers(this.listenCtx, meeting, live);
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
   * Speaks `text` sentence by sentence, queued behind earlier lines; see speakLine in playback.ts
   * for the full contract (first sentence gating, streaming says, duration reporting).
   */
  async say(meeting: Meeting, text: string, opts?: SayOptions): Promise<SayOutcome> {
    return speakLine(this.playbackCtx, meeting, text, opts);
  }

  /**
   * Plays the listening tone into the channel at once and does not wait for it; see
   * playListeningTone in playback.ts for when a tone is dropped.
   */
  async tone(meeting: Meeting): Promise<boolean> {
    return playListeningTone(this.playbackCtx, meeting);
  }

  /** The chime is rendered on first use and kept: it is the same bytes every time. */
  private tonePcm(): Buffer {
    this.toneClip ??= renderListeningTone();
    return this.toneClip;
  }

  /** Synthesizes fixed lines into the clip cache in the background (say.prewarm). */
  async prewarm(meeting: Meeting, lines: string[]): Promise<number> {
    return prewarmLines(this.playbackCtx, meeting, lines);
  }

  /**
   * Barge-in: a person started talking, so stop speaking; see cancelSpeaking in playback.ts.
   * Returns how many lines were stopped or dropped; 0 when nothing was being said. Never throws.
   */
  async cancelSpeech(meeting: Meeting): Promise<number> {
    return cancelSpeaking(this.playbackCtx, meeting);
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
      log: this.opts.log,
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
