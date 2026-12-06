import { once } from "node:events";
import { Readable } from "node:stream";
import {
  OPUS_FRAME_MS,
  OPUS_FRAME_SAMPLES,
  PLAYBACK_BYTES_PER_S,
  mixWhiteNoise,
  pcmFrames,
  upsampleToStereo48k,
} from "./audio.js";
import { ConfigError, tokenKeyFor, resolveToken } from "./config.js";
import { formatScorecard, summarize } from "./expect.js";
import { prosodyFor } from "./prosody.js";
import { loadDiscordRuntime } from "./runtime.js";
import { pcmDurationMs, planStart, waitUntilMs } from "./schedule.js";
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
  const sent = await channel.send(text);
  // Kept so a platform reply reference to this line can be traced back to the step that asked.
  return sent?.id;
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
    const startedAt = Date.now();
    const onMessage = (message) => {
      if (message.channelId !== textChannelId) return;
      if (ourIds.has(message.author.id)) return;
      finish({
        replied: true,
        elapsedMs: Date.now() - startedAt,
        author: message.author.username,
        content: message.content,
      });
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

/**
 * Reply windows for per-line expectations. One listener per simulated bot feeds a shared queue.
 *
 * A reply belongs to the step that prompted it, so attribution prefers an explicit correlation
 * over arrival order. When the platform carries one - Discord's reply reference
 * (`message.reference.messageId`) naming the chat line the simulator posted for that step - the
 * reply settles exactly that step's window, even while several windows are open and answers come
 * back out of order. An uncorrelated reply (a voice utterance, or a chat line posted without a
 * reply reference) goes to the most recently opened window that expects one, because that is the
 * step that just asked. It used to go to the oldest open window, which let a stale `eventual`
 * window swallow a later step's answer and fail the line that had just been answered
 * (hivecommons/hive#21629).
 */
export function createReplyTracker({ participants, textChannelId, ourIds, log, signal }) {
  const windows = new Set();
  let closed = false;

  /** The open window matching `predicate` that was opened last. */
  const newest = (predicate) => {
    let best;
    for (const window of windows) {
      if (window.settled || !predicate(window)) continue;
      if (!best || window.openedAt >= best.openedAt) best = window;
    }
    return best;
  };

  /** Attributes one chat message or one voice utterance to the step that prompted it. */
  const attribute = ({ author, content, referenceId }) => {
    let target;
    if (referenceId) {
      target = newest((window) => window.messageId === referenceId);
      if (!target) {
        log.debug(`ignoring ${author}: reply references a line no open window posted`);
        return;
      }
    } else {
      target = newest((window) => window.expectsReply) ?? newest(() => true);
      if (target) {
        const competing = [...windows].filter((w) => !w.settled && w.expectsReply).length;
        if (competing > 1) {
          log.debug(
            `${competing} reply windows are open; attributing to the most recent (step ${target.step})`,
          );
        }
      }
    }
    if (!target) {
      log.debug(`ignoring ${author}: no expectation is open`);
      return;
    }
    if (content === undefined) log.info(`${author} started speaking`);
    else log.info(`reply from ${author}: ${clip(content)}`);
    target.settle({
      replied: true,
      elapsedMs: Date.now() - target.openedAt,
      author,
      content,
      step: target.step,
      correlated: Boolean(referenceId),
    });
  };

  const onMessage = (message) => {
    if (message.channelId !== textChannelId) return;
    if (ourIds.has(message.author.id)) return;
    attribute({
      author: message.author.username,
      content: message.content,
      referenceId: message.reference?.messageId,
    });
  };

  for (const participant of participants) {
    participant.client.on("messageCreate", onMessage);
  }

  function open(expectation, meta = {}) {
    let window;
    const outcome = new Promise((resolve) => {
      window = {
        step: meta.index,
        text: meta.text,
        /** Discord id of the chat line posted for this step, when it was a chat step. */
        messageId: undefined,
        openedAt: Date.now(),
        expectsReply: expectation.reply !== "no",
        settled: false,
        attachMessageId(id) {
          if (!window.settled) window.messageId = id;
        },
        settle(result) {
          if (window.settled) return;
          window.settled = true;
          clearTimeout(timer);
          windows.delete(window);
          resolve(result);
        },
      };
      const timer = setTimeout(
        () => window.settle({ replied: false, elapsedMs: expectation.byS * 1000 }),
        expectation.byS * 1000,
      );
      timer.unref?.();
      windows.add(window);
      if (closed) window.settle({ replied: false, aborted: true });
    });
    outcome.attachMessageId = (id) => window.attachMessageId(id);
    return outcome;
  }

  function close() {
    closed = true;
    for (const participant of participants) {
      participant.client.off("messageCreate", onMessage);
    }
    for (const window of [...windows]) {
      window.settle({ replied: false, aborted: true });
    }
  }

  if (signal) {
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
  }

  /** A non-simulated speaker started talking in the voice channel. */
  function onVoice(userId, name) {
    if (ourIds.has(userId)) return;
    attribute({ author: name ?? `user ${userId}`, content: undefined });
  }

  return { open, close, onVoice };
}

/**
 * Finds the non-simulated voice speakers that may answer Betty's lines, and wires the voice
 * receivers so a spoken answer scores like a chat one. Betty appears in `testing-betty` as a bot
 * ("Hive Meeting Attendee"), so "bot" mode accepts any non-simulated bot in the channel and
 * ignores humans (the operator may be in the room). "any" accepts humans too, for a clear 1:1
 * room. "off" disables voice replies.
 */
async function watchVoiceReplies({ config, participants, ourIds, tracker, log }) {
  if (config.replyVoice === "off") return;
  const known = new Map();
  const accepts = (member) => config.replyVoice === "any" || member?.user?.bot === true;
  try {
    const channel = await participants[0].guild.channels.fetch(config.voiceChannelId);
    for (const [id, member] of channel.members ?? []) {
      if (ourIds.has(id) || !accepts(member)) continue;
      known.set(id, member.displayName ?? member.user?.username ?? `user ${id}`);
    }
  } catch (err) {
    log.debug(`cannot list voice channel members: ${err?.message ?? err}`);
  }
  // Late joiners: remember their identity before their first spoken line.
  for (const participant of participants) {
    participant.client.on("voiceStateUpdate", (oldState, newState) => {
      if (newState.channelId !== config.voiceChannelId) return;
      if (ourIds.has(newState.id) || known.has(newState.id)) return;
      if (accepts(newState.member)) {
        known.set(newState.id, newState.member?.displayName ?? `user ${newState.id}`);
      }
    });
  }
  for (const participant of participants) {
    try {
      const speaking = participant.connection?.receiver?.speaking;
      if (!speaking) continue;
      speaking.on("start", (userId) => {
        if (ourIds.has(userId) || !known.has(userId)) return;
        tracker.onVoice(userId, known.get(userId));
      });
      log.debug("listening for voice replies");
    } catch (err) {
      log.debug(`cannot listen for voice replies: ${err?.message ?? err}`);
    }
  }
}

/** A finished playback handle for a line that went out as a chat message. */
function chatHandle(messageId) {
  return {
    mode: "chat",
    messageId,
    durationMs: 0,
    startedAt: Date.now(),
    done: Promise.resolve(),
  };
}

/**
 * Performs one step and returns a playback handle. Chat lines (and voice lines that fall back to
 * chat) finish before returning. A voice line starts playing and returns immediately with its
 * estimated clip length, so the scheduler can overlap the next line with it. A speaker never has
 * two clips in flight: Discord allows one outgoing stream per connection, so a step for a speaker
 * whose previous line is still playing waits for it first.
 */
async function performStep({
  runtime,
  config,
  participant,
  speaker,
  step,
  log,
  index,
  noiseSnrDb,
}) {
  if (participant.group.speakers.length > 1) {
    await setNickname(participant, speaker.nickname, log);
  }
  if (step.mode === "chat") {
    const messageId = await postChat(participant, config, step.text);
    return chatHandle(messageId);
  }
  if (!config.ttsEnabled) {
    log.warn("TTS_TOKEN is unset; posting this voice step to chat instead");
    const messageId = await postChat(participant, config, step.text);
    return chatHandle(messageId);
  }
  if (participant.busy) {
    // One utterance at a time per Discord user, even when the scenario tries to overlap them.
    await participant.busy;
  }
  const { text, speed } = prosodyFor(step, index);
  if (text !== step.text) log.debug(`prosody: "${clip(text)}"`);
  let pcm;
  try {
    pcm = await synthesize({
      baseUrl: config.ttsUrl,
      token: config.ttsToken,
      text,
      voice: speaker.voice,
      speed,
    });
  } catch (err) {
    log.warn(`speech synthesis failed (${err.message}); posting to chat instead`);
    return chatHandle(await postChat(participant, config, text));
  }
  if (noiseSnrDb !== undefined) {
    // Seeded by step index: the same scenario always plays the same noise bed.
    pcm = mixWhiteNoise(pcm, noiseSnrDb, index + 1);
    log.debug(`mixed a white-noise bed at ${noiseSnrDb} dB SNR`);
  }
  const stereo = upsampleToStereo48k(pcm);
  const durationMs = pcmDurationMs(stereo.length, PLAYBACK_BYTES_PER_S);
  log.debug(`playing ${(durationMs / 1000).toFixed(2)} s of audio (${speaker.voice})`);
  const startedAt = Date.now();
  const done = playPcm(runtime, participant.player, stereo, log);
  participant.busy = done;
  void done.then(() => {
    if (participant.busy === done) participant.busy = undefined;
  });
  return { mode: "voice", durationMs, startedAt, done };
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
  const playback = [];
  const rawResults = [];
  let tracker;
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
    tracker = createReplyTracker({
      participants,
      textChannelId: config.textChannelId,
      ourIds,
      log,
      signal,
    });
    await watchVoiceReplies({ config, participants, ourIds, tracker, log });

    const total = scenario.steps.length;
    /** The last voice clip, the anchor for overlap and interrupt timing. */
    let prev;
    for (const [index, step] of scenario.steps.entries()) {
      if (signal?.aborted) {
        log.warn("interrupted; skipping the remaining steps");
        break;
      }
      const participant = bySpeaker.get(step.speaker);
      log.info(`[${index + 1}/${total}] ${step.speaker} (${step.mode}): ${clip(step.text)}`);

      // Cadence: normal steps wait out the previous clip and pause delay_ms; overlap/interrupt
      // steps start at a precomputed offset instead of waiting for it to finish.
      const plan = planStart(step, prev);
      if (plan.afterPrevEnd) {
        if (prev) await prev.done;
        await delay(plan.delayMs, signal);
      } else {
        const waitMs = waitUntilMs(plan.atMs, Date.now());
        if (waitMs > 0) log.debug(`overlapping: starting in ${waitMs} ms`);
        await delay(waitMs, signal);
      }
      if (signal?.aborted) break;

      // Legacy reply watch, kept for scenarios without expectations.
      const replyWait =
        !step.expectation && step.waitForReplyMs > 0
          ? waitForReply(
              participants,
              config.textChannelId,
              ourIds,
              step.waitForReplyMs,
              log,
              signal,
            )
          : undefined;

      let pending;
      let window;
      if (step.expectation) {
        const result = {
          index,
          speaker: step.speaker,
          text: step.text,
          expectation: step.expectation,
          outcome: undefined,
        };
        // The window carries the step identity so a reply can be traced back to the step that
        // asked, and so a chat line can bind the message id a reply reference would name.
        window = tracker.open(step.expectation, { index, text: step.text });
        pending = window.then((outcome) => {
          result.outcome = outcome;
          return outcome;
        });
        result.pending = pending;
        rawResults.push(result);
      }

      // Open the reply window before the line plays so a fast reply is not missed.
      const handle = await performStep({
        runtime,
        config,
        participant,
        speaker: speakerByName.get(step.speaker),
        step,
        log,
        index,
        noiseSnrDb: scenario.noiseSnrDb,
      });
      if (window && handle.messageId) window.attachMessageId(handle.messageId);
      playback.push(handle.done);
      if (handle.mode === "voice") prev = handle;
      if (replyWait) await replyWait;
      // `yes` waits for the answer before moving on; `eventual` and `no` do not hold the room.
      if (pending && step.expectation.reply === "yes") await pending;
    }

    // Let every open reply window run out and every clip finish before scoring and cleanup.
    await Promise.all(rawResults.map((result) => result.pending));
    await Promise.all(playback);
    let summary;
    if (rawResults.length > 0) {
      summary = summarize(rawResults);
      log.info(`\n${formatScorecard(scenario.name, summary, scenario.strict)}`);
    }
    log.info("scenario complete");
    return summary;
  } finally {
    tracker?.close();
    // Deterministic cleanup: never destroy a connection with a clip still being written.
    await Promise.allSettled(playback);
    await cleanup(participants, log);
    log.info("left the channel");
  }
}
