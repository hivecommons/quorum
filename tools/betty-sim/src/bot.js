import { once } from "node:events";
import { Readable } from "node:stream";
import {
  OPUS_FRAME_MS,
  OPUS_FRAME_SAMPLES,
  PLAYBACK_BYTES_PER_S,
  pcmFrames,
  upsampleToStereo48k,
} from "./audio.js";
import { ConfigError, tokenKeyFor, resolveToken } from "./config.js";
import { loadDiscordRuntime } from "./runtime.js";
import { synthesize } from "./tts.js";

const JOIN_TIMEOUT_MS = 20_000;
/** Extra time after the last frame before playback is treated as finished. */
const PLAYBACK_GRACE_MS = 5_000;
const MAX_LOG_TEXT = 160;

/** Groups speakers by the bot token they will use: one Discord client per token. */
export function groupSpeakers(env, scenario) {
  const groups = new Map();
  for (const speaker of scenario.speakers) {
    const { token, source } = resolveToken(env, speaker.name);
    if (!token) {
      throw new ConfigError(
        `no token for speaker "${speaker.name}": set ${tokenKeyFor(speaker.name)} or DISCORD_TOKEN`,
      );
    }
    let group = groups.get(token);
    if (!group) {
      group = { token, source, speakers: [] };
      groups.set(token, group);
    }
    group.speakers.push(speaker.name);
  }
  return [...groups.values()];
}

/** What token each speaker would use, by env key name only. Safe to print in a dry run. */
export function describeSpeakers(env, scenario) {
  return scenario.speakers.map((speaker) => {
    const { source } = resolveToken(env, speaker.name);
    return { name: speaker.name, nickname: speaker.nickname, tokenSource: source ?? null };
  });
}

function delay(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function clip(text) {
  return text.length > MAX_LOG_TEXT ? `${text.slice(0, MAX_LOG_TEXT)}...` : text;
}

async function connect(runtime, config, group, needsVoice, log) {
  const client = runtime.createClient();
  let connection;
  try {
    client.on("error", (err) => log.warn(`discord client error: ${err?.message ?? err}`));
    client.on("warn", (message) => log.debug(`discord warn: ${message}`));
    // Registered before login: discord.js usually resolves login() once READY arrives, but a
    // listener attached after that would wait forever.
    const ready = once(client, "ready");
    // If login fails first, `ready` would otherwise be an unhandled rejection.
    ready.catch(() => {});
    await client.login(group.token);
    await ready;

    const guild = await client.guilds.fetch(config.guildId);
    let player;
    if (needsVoice) {
      const channel = await guild.channels.fetch(config.voiceChannelId);
      if (!channel?.isVoiceBased?.()) {
        throw new ConfigError(`VOICE_CHANNEL_ID ${config.voiceChannelId} is not a voice channel`);
      }
      // @discordjs/voice keys its connection registry by guild and group, and the default group is
      // "default" for every connection in a process. Without a per-bot group the second and third
      // simulated participants would reuse the first bot's voice connection: their audio would go
      // out under the first bot's SSRC (attributed to the wrong person) and their players would
      // compete for that one connection, dropping lines. The bot's own user id is unique here.
      connection = runtime.joinVoiceChannel({
        channelId: config.voiceChannelId,
        guildId: config.guildId,
        adapterCreator: guild.voiceAdapterCreator,
        group: client.user.id,
      });
      await runtime.entersState(connection, runtime.VoiceConnectionStatus.Ready, JOIN_TIMEOUT_MS);
      player = runtime.createAudioPlayer();
      connection.subscribe(player);
      log.info(`joined voice channel ${config.voiceChannelId} (${group.source})`);
    }
    return {
      group,
      client,
      guild,
      connection,
      player,
      currentNickname: undefined,
      nicknameWarned: false,
    };
  } catch (err) {
    // A half-connected group must not leak a client or a voice connection into the run.
    try {
      connection?.destroy();
    } catch {
      // Best effort: the original error is what matters.
    }
    try {
      client.destroy();
    } catch {
      // Best effort.
    }
    throw err;
  }
}

async function setNickname(participant, nickname, log) {
  if (participant.currentNickname === nickname) return;
  try {
    const members = participant.guild.members;
    const me = members.me ?? (await members.fetchMe());
    await me.setNickname(nickname);
    participant.currentNickname = nickname;
  } catch (err) {
    if (!participant.nicknameWarned) {
      participant.nicknameWarned = true;
      log.warn(
        "cannot change the bot nickname; lines from this shared token will not be " +
          `separately attributed (${err?.message ?? err})`,
      );
    }
  }
}

async function postChat(participant, config, text) {
  const channel = await participant.client.channels.fetch(config.textChannelId);
  if (!channel?.isTextBased?.()) {
    throw new ConfigError(`TEXT_CHANNEL_ID ${config.textChannelId} is not a text channel`);
  }
  await channel.send(text);
}

/** Plays 48 kHz stereo PCM as Opus packets; resolves when the player is idle or the guard expires. */
function playPcm(runtime, player, pcm, log) {
  const frames = pcmFrames(pcm);
  if (frames.length === 0) return Promise.resolve();
  const encoder = runtime.createEncoder();
  let index = 0;
  let freed = false;
  const free = () => {
    if (!freed) {
      freed = true;
      encoder.delete?.();
    }
  };
  // Encode lazily, one frame per read, so a long line never blocks the event loop.
  const stream = new Readable({
    objectMode: true,
    read() {
      const frame = frames[index++];
      if (!frame) {
        free();
        this.push(null);
        return;
      }
      try {
        this.push(encoder.encode(frame, OPUS_FRAME_SAMPLES));
      } catch (err) {
        free();
        this.destroy(err);
      }
    },
    destroy(err, callback) {
      free();
      callback(err);
    },
  });
  stream.on("error", (err) => log.warn(`audio stream error: ${err?.message ?? err}`));

  return new Promise((resolve) => {
    const status = runtime.AudioPlayerStatus.Idle;
    const timer = setTimeout(done, frames.length * OPUS_FRAME_MS + PLAYBACK_GRACE_MS);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      player.off(status, done);
      stream.destroy();
      resolve();
    }
    player.once(status, done);
    try {
      player.play(runtime.createAudioResource(stream));
    } catch (err) {
      log.warn(`speech playback failed: ${err?.message ?? err}`);
      done();
    }
  });
}

/**
 * Waits up to `timeoutMs` for a live chat message in the text channel that one of our bots did
 * not send. Listening starts immediately, so a reply during playback still counts; aborting the
 * run resolves it early so shutdown stays prompt.
 */
function waitForReply(participants, textChannelId, ourIds, timeoutMs, log, signal) {
  return new Promise((resolve) => {
    let settled = false;
    const onMessage = (message) => {
      if (message.channelId !== textChannelId) return;
      if (ourIds.has(message.author.id)) return;
      finish({ replied: true, author: message.author.username, content: message.content });
    };
    const onAbort = () => finish({ replied: false, aborted: true });
    const timer = setTimeout(() => finish({ replied: false }), timeoutMs);
    timer.unref?.();
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const participant of participants) {
        participant.client.off("messageCreate", onMessage);
      }
      if (result.aborted) {
        log.warn("interrupted while waiting for a reply");
      } else if (result.replied) {
        log.info(`reply from ${result.author}: ${clip(result.content)}`);
      } else {
        log.warn(`no reply within ${timeoutMs} ms`);
      }
      resolve(result);
    }
    for (const participant of participants) {
      participant.client.on("messageCreate", onMessage);
    }
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function performStep({ runtime, config, participant, speaker, step, log }) {
  if (participant.group.speakers.length > 1) {
    await setNickname(participant, speaker.nickname, log);
  }
  if (step.mode === "chat") {
    await postChat(participant, config, step.text);
    return;
  }
  if (!config.ttsEnabled) {
    log.warn("TTS_TOKEN is unset; posting this voice step to chat instead");
    await postChat(participant, config, step.text);
    return;
  }
  let pcm;
  try {
    pcm = await synthesize({
      baseUrl: config.ttsUrl,
      token: config.ttsToken,
      text: step.text,
      voice: speaker.voice,
    });
  } catch (err) {
    log.warn(`speech synthesis failed (${err.message}); posting to chat instead`);
    await postChat(participant, config, step.text);
    return;
  }
  const stereo = upsampleToStereo48k(pcm);
  const seconds = stereo.length / PLAYBACK_BYTES_PER_S;
  log.debug(`playing ${seconds.toFixed(2)} s of audio (${speaker.voice})`);
  await playPcm(runtime, participant.player, stereo, log);
}

async function cleanup(participants, log) {
  for (const participant of participants) {
    try {
      participant.connection?.destroy();
    } catch (err) {
      log.debug(`leaving voice failed: ${err?.message ?? err}`);
    }
    try {
      participant.client.destroy();
    } catch (err) {
      log.debug(`destroying client failed: ${err?.message ?? err}`);
    }
  }
}

/**
 * Runs the scenario in order against the real guild. Returns when every step has run or the
 * abort signal fires; voice connections and clients are always torn down. `runtime` is injectable
 * so tests can drive the run with fake clients and connections.
 */
export async function runScenario({ config, scenario, env, log, signal, runtime: given }) {
  const groups = groupSpeakers(env, scenario);
  const runtime = given ?? (await loadDiscordRuntime());
  const voiceSpeakers = new Set(
    scenario.steps.filter((s) => s.mode === "voice").map((s) => s.speaker),
  );
  const participants = [];
  try {
    for (const group of groups) {
      const needsVoice =
        config.ttsEnabled && group.speakers.some((name) => voiceSpeakers.has(name));
      participants.push(await connect(runtime, config, group, needsVoice, log));
    }
    const ourIds = new Set(participants.map((p) => p.client.user?.id).filter(Boolean));
    const bySpeaker = new Map();
    for (const participant of participants) {
      for (const name of participant.group.speakers) bySpeaker.set(name, participant);
    }
    const speakerByName = new Map(scenario.speakers.map((speaker) => [speaker.name, speaker]));

    const total = scenario.steps.length;
    for (const [index, step] of scenario.steps.entries()) {
      if (signal?.aborted) {
        log.warn("interrupted; skipping the remaining steps");
        break;
      }
      const participant = bySpeaker.get(step.speaker);
      log.info(`[${index + 1}/${total}] ${step.speaker} (${step.mode}): ${clip(step.text)}`);
      await delay(step.delayMs, signal);
      if (signal?.aborted) break;
      // Arm the reply watch before speaking/posting so a fast reply is not missed.
      const replyWait =
        step.waitForReplyMs > 0
          ? waitForReply(
              participants,
              config.textChannelId,
              ourIds,
              step.waitForReplyMs,
              log,
              signal,
            )
          : undefined;
      await performStep({
        runtime,
        config,
        participant,
        speaker: speakerByName.get(step.speaker),
        step,
        log,
      });
      if (replyWait) await replyWait;
    }
    log.info("scenario complete");
  } finally {
    await cleanup(participants, log);
    log.info("left the channel");
  }
}
