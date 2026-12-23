import {
  Utterance,
  concatSamples,
  encodeWav,
  samplesMs,
  toMono16k,
  trimSilence,
} from "../audio.js";
import type { Meeting, Person } from "../meeting.js";
import { nameHints, type Transcriber } from "../transcribe.js";
import { RnnoiseFilter, SpeechFilter, type DenoiseFactory } from "./noise.js";
import {
  MS_PER_S,
  nameOf,
  type DiscordAdapterOptions,
  type Live,
  type PendingSegment,
  type SpeakerQueue,
} from "./shared.js";
import type { MessageLike, VoiceStateLike } from "./types.js";

/**
 * The bot's intake on a live voice channel, split out of adapter.ts (#338): typed lines in the
 * channel's built-in text chat, membership changes, and each speaking user's Opus stream decoded,
 * cut at silence and sent to the shared Whisper service. The functions take the adapter's state
 * through a ListenContext.
 */

/**
 * Undecodable packets one speaker stream may drop within DECODE_DROP_WINDOW_MS before the loss
 * is promoted to a warn line: sustained loss must be visible at the default log level, without
 * a warn line per packet (each drop still counts in quorum_audio_packets_dropped_total).
 */
const DECODE_DROP_WARN_THRESHOLD = 10;
/** Window the undecodable-packet warn threshold is measured over, per speaker stream. */
const DECODE_DROP_WINDOW_MS = 60_000;

/** What the listening code needs from the adapter that owns the meetings. */
export interface ListenContext {
  readonly opts: DiscordAdapterOptions;
  /** Live meetings by id; intake reads it to attribute chat, members and speech to meetings. */
  readonly live: ReadonlyMap<string, Live>;
  readonly now: () => number;
  /** The bot's own user id, so its member is skipped and its own messages are ignored. */
  selfId(): string | undefined;
  /** The loaded RNNoise engine, when QUORUM_NOISE_SUPPRESSION=rnnoise and it loaded. */
  denoiser(): DenoiseFactory | undefined;
}

/**
 * A typed line in the voice channel's built-in text chat (it shares the voice channel's id).
 * Other channels, bots, webhooks and our own messages are ignored.
 */
export function onChatMessage(ctx: ListenContext, msg: MessageLike): void {
  if (msg.author.bot || msg.webhookId || msg.author.id === ctx.selfId()) {
    return;
  }
  for (const [id, live] of ctx.live) {
    if (msg.channelId !== live.channel.id) continue;
    const meeting = ctx.opts.registry.get(id);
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

export function syncMembers(ctx: ListenContext, meeting: Meeting, live: Live): void {
  for (const m of live.channel.members.values()) {
    // Every member is a participant except quorum itself. Another bot in the channel (another
    // agent, a simulated speaker) is someone whose speech must be attributed by name, so it is
    // not hidden behind a bot flag the way quorum's own member is.
    if (m.id === ctx.selfId()) continue;
    const name = nameOf(m, m.id);
    live.names.set(m.id, name);
    meeting.addParticipant({ id: m.id, name });
  }
}

export function onMemberVoiceState(
  ctx: ListenContext,
  before: VoiceStateLike,
  after: VoiceStateLike,
): void {
  for (const [id, live] of ctx.live) {
    const meeting = ctx.opts.registry.get(id);
    if (!meeting || after.id === ctx.selfId()) continue;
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

function speaker(live: Live, userId: string): Person {
  const cached = live.names.get(userId) ?? nameOf(live.channel.members.get(userId), userId);
  return { id: userId, name: cached };
}

/** Builds a filter for one speaker stream from config, with RNNoise when it is loaded. */
function createFilter(ctx: ListenContext): SpeechFilter {
  const cfg = ctx.opts.config;
  const factory = ctx.denoiser();
  const denoiser =
    factory && cfg.noiseSuppression === "rnnoise" ? new RnnoiseFilter(factory) : undefined;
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
      ctx.opts.metrics?.denoiserFallback();
      ctx.opts.log.warn("discord: RNNoise failed; this stream falls back to the energy gate", {
        error: String(err),
      });
    },
  );
}

/** Subscribes to one user's audio until silence, cutting it into segments. */
export function listenTo(ctx: ListenContext, meeting: Meeting, live: Live, userId: string): void {
  if (live.listening.has(userId) || meeting.terminal) {
    return;
  }
  live.listening.add(userId);
  const { config, runtime } = ctx.opts;
  const stream = live.connection.receiver.subscribe(userId, {
    end: { behavior: runtime.voice.AfterSilence, duration: config.discordSilenceMs },
  });
  const decoder = runtime.createDecoder();
  const utterance = new Utterance(ctx.now() - live.joinedAt);
  const filter = createFilter(ctx);
  const statsIntervalMs = config.noiseStatsIntervalS * MS_PER_S;
  const maxMs = config.discordMaxSegmentS * MS_PER_S;
  let decodeDrops = 0;
  let decodeDropWindowStart = 0;
  stream.on("data", (packet: Buffer) => {
    try {
      const filtered = filter.process(toMono16k(decoder.decode(packet)));
      utterance.push(filtered.samples);
    } catch (err) {
      ctx.opts.metrics?.audioPacketDropped();
      const now = ctx.now();
      if (now - decodeDropWindowStart >= DECODE_DROP_WINDOW_MS) {
        decodeDropWindowStart = now;
        decodeDrops = 0;
      }
      decodeDrops += 1;
      if (decodeDrops === DECODE_DROP_WARN_THRESHOLD) {
        ctx.opts.log.warn("discord: dropping undecodable packets; speech is being lost", {
          speaker: userId,
          dropped: decodeDrops,
          window_s: DECODE_DROP_WINDOW_MS / MS_PER_S,
        });
      }
      ctx.opts.log.debug("discord: dropped an undecodable packet", { error: String(err) });
      return;
    }
    filter.stats.maybeLog(ctx.opts.log, userId, ctx.now(), statsIntervalMs);
    if (utterance.durationMs >= maxMs) {
      enqueueFlush(ctx, meeting, live, userId, utterance);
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
    filter.stats.logFinal(ctx.opts.log, userId);
    enqueueFlush(ctx, meeting, live, userId, utterance);
  };
  stream.once("end", done);
  stream.once("error", (err: Error) => {
    ctx.opts.log.warn("discord: audio stream error", { error: err.message });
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
function enqueueFlush(
  ctx: ListenContext,
  meeting: Meeting,
  live: Live,
  userId: string,
  utterance: Utterance,
): void {
  const { config } = ctx.opts;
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
    void drainSpeaker(ctx, meeting, live, userId, q);
  }
}

async function drainSpeaker(
  ctx: ListenContext,
  meeting: Meeting,
  live: Live,
  userId: string,
  q: SpeakerQueue,
): Promise<void> {
  q.running = true;
  const maxMs = ctx.opts.config.discordMaxSegmentS * MS_PER_S;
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
        ctx.opts.log.info("discord: transcription backlog merged into one request", {
          segments: batch.length,
          audio_ms: Math.round(total),
        });
      }
      const first = batch[0] as PendingSegment;
      const last = batch[batch.length - 1] as PendingSegment;
      await flush(ctx, meeting, live, userId, {
        samples: concatSamples(batch.map((b) => b.samples)),
        startMs: first.startMs,
        endMs: last.endMs,
      });
    }
  } finally {
    q.running = false;
  }
}

async function flush(
  ctx: ListenContext,
  meeting: Meeting,
  live: Live,
  userId: string,
  { samples, startMs, endMs }: { samples: Int16Array; startMs: number; endMs: number },
): Promise<void> {
  let text: string;
  try {
    text = await (ctx.opts.transcriber as Transcriber).transcribe(encodeWav(samples), {
      hints: nameHints(meeting.displayName),
    });
  } catch (err) {
    ctx.opts.log.warn("discord: transcription failed; segment dropped", {
      meeting_id: meeting.id,
      error: String(err),
    });
    ctx.opts.metrics?.segmentDropped("discord");
    return;
  }
  if (meeting.terminal && !ctx.opts.registry.get(meeting.id)) {
    return;
  }
  meeting.addSegment({
    key: `${userId}:${Math.round(startMs)}`,
    speaker: speaker(live, userId),
    text,
    start: startMs / MS_PER_S,
    end: endMs / MS_PER_S,
    final: true,
  });
}
