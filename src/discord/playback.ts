import { Readable } from "node:stream";
import type { SayOptions, SayOutcome } from "../adapter.js";
import {
  OPUS_FRAME_MS,
  OPUS_FRAME_SAMPLES,
  PLAYBACK_BYTES_PER_S,
  pcmFrames,
  upsampleToStereo48k,
} from "../audio.js";
import { QuorumError } from "../errors.js";
import type { Meeting } from "../meeting.js";
import { splitSentences, type SpeechSynth } from "./speech.js";
import { MS_PER_S, SpeechCancelled, type DiscordAdapterOptions, type Live } from "./shared.js";
import type { AudioPlayerLike } from "./types.js";

/**
 * The bot's spoken output on a live voice channel: `say` lines synthesized sentence by sentence
 * and played one clip after another, the listening tone, and the barge-in that cuts them. Split
 * out of adapter.ts (#338); the functions take the adapter's state through a PlaybackContext.
 */

/** Extra time a clip may take past its own length before the queue moves on regardless. */
const PLAYBACK_GRACE_MS = 5000;

/** What the playback code needs from the adapter that owns the meetings. */
export interface PlaybackContext {
  readonly opts: DiscordAdapterOptions;
  /** Live meetings by id; playback reads it to find a meeting's queue and check its ownership. */
  readonly live: ReadonlyMap<string, Live>;
  /** Synthesis with the clip cache, shared by every meeting; undefined without QUORUM_TTS_URL. */
  readonly synth: SpeechSynth | undefined;
  readonly now: () => number;
  /** The rendered listening tone, made on first use and kept by the adapter. */
  tonePcm(): Buffer;
}

/**
 * Speaks `text` sentence by sentence, queued behind earlier lines (DiscordAdapter.say).
 * Sentences are synthesized one after another (cached ones cost nothing) and each plays as soon
 * as it is ready and the one before it has finished, so the first sound comes after one
 * sentence's synthesis. Resolves once the first sentence is ready, so a TTS failure on it answers
 * upstream_error; a later sentence that fails is skipped and logged. `durationMs` is given when
 * every sentence was ready by then.
 */
export async function speakLine(
  ctx: PlaybackContext,
  meeting: Meeting,
  text: string,
  opts?: SayOptions,
): Promise<SayOutcome> {
  const synth = ctx.synth;
  if (!synth) {
    throw new QuorumError(
      "platform_unavailable",
      "QUORUM_TTS_URL is not set, so the bot cannot speak on Discord",
    );
  }
  const live = ctx.live.get(meeting.id);
  if (!live?.player) {
    throw new QuorumError("not_live", "the bot is not in the voice channel");
  }
  const voice = meeting.voiceId ?? ctx.opts.config.ttsVoice;
  const startedAt = ctx.now();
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
          ctx.opts.metrics?.sayDeliveryFailed("synthesize_skip");
        } else if (!failed) {
          ctx.opts.metrics?.sayDeliveryFailed("synthesize_skip");
          ctx.opts.log.warn("discord: a sentence could not be synthesized; skipped", {
            meeting_id: meeting.id,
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
  cutTone(live);
  drain(ctx, meeting, live);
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
  const firstAudioMs = ctx.now() - startedAt;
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
 * Plays the listening tone into the channel at once and does not wait for it (the adapter's
 * `tone`). Dropped (false) when the bot cannot speak (no TTS configured, so no player) or is not
 * in the channel, when a line is queued or playing, or when a tone is already playing. A `say`
 * that starts during the tone cuts it (cutTone), so the tone never delays speech. Never throws.
 */
export async function playListeningTone(ctx: PlaybackContext, meeting: Meeting): Promise<boolean> {
  const live = ctx.live.get(meeting.id);
  if (!live?.player || live.playing || live.clips.length > 0 || live.toning) {
    return false;
  }
  try {
    live.toning = true;
    void playClip(ctx, meeting, live, upsampleToStereo48k(ctx.tonePcm())).then(
      ({ failure }) => {
        live.toning = false;
        if (failure === undefined) {
          ctx.opts.metrics?.sayTone("discord", "played");
        } else {
          // A stalled tone lands here too, as one more drop the tone counter already covers.
          toneNotPlayed(ctx, meeting, failure);
        }
      },
      (err: unknown) => {
        live.toning = false;
        toneNotPlayed(ctx, meeting, String(err));
      },
    );
    return true;
  } catch (err) {
    live.toning = false;
    toneNotPlayed(ctx, meeting, String(err));
    return false;
  }
}

/** A tone the bot tried to play and could not; say.tone may already have answered played:true. */
function toneNotPlayed(ctx: PlaybackContext, meeting: Meeting, error: string): void {
  ctx.opts.metrics?.sayTone("discord", "dropped");
  ctx.opts.log.warn("discord: listening tone not played", { meeting_id: meeting.id, error });
}

/** Synthesizes fixed lines into the clip cache in the background (say.prewarm). */
export async function prewarmLines(
  ctx: PlaybackContext,
  meeting: Meeting,
  lines: string[],
): Promise<number> {
  if (!ctx.synth) {
    return 0;
  }
  return ctx.synth.prewarm(lines, meeting.voiceId ?? ctx.opts.config.ttsVoice);
}

/**
 * Barge-in: a person started talking, so stop speaking (DiscordAdapter.cancelSpeech). Stops the
 * clip playing now and drops every clip queued behind it (sentences not synthesized yet are never
 * asked for); a `say` still waiting for its first sentence resolves with `cancelled: true`.
 * Returns how many lines were stopped or dropped; 0 when nothing was being said. Never throws.
 */
export async function cancelSpeaking(ctx: PlaybackContext, meeting: Meeting): Promise<number> {
  const live = ctx.live.get(meeting.id);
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
  cutSpeech(live);
  ctx.opts.log.info("discord: speech cancelled (barge-in)", { cancelled: lines.size });
  return lines.size;
}

/**
 * Stops speaking because a person started talking (QUORUM_BARGE_IN): drops the clips not yet
 * played and stops the one playing. The generation bump makes an in-flight playback loop skip
 * whatever it had already awaited, so nothing queued before the interruption is heard, and lets
 * the next `say` start a fresh drain instead of waiting on the ended one.
 */
export function cutSpeech(live: Live): void {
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
function cutTone(live: Live): void {
  if (live.toning) {
    live.player?.stop(true);
  }
}

/** Drops whatever is queued and stops the clip playing; teardown for a leaving meeting. */
export function stopSpeech(live: Live): void {
  live.clips.length = 0;
  live.player?.stop(true);
}

function drain(ctx: PlaybackContext, meeting: Meeting, live: Live): void {
  if (!live.playing) {
    live.playing = true;
    live.drained = playQueued(ctx, meeting, live);
  }
}

async function playQueued(ctx: PlaybackContext, meeting: Meeting, live: Live): Promise<void> {
  const gen = live.speechGen;
  try {
    for (let next = live.clips.shift(); next; next = live.clips.shift()) {
      live.currentLine = next.line;
      const pcm = await next.pcm;
      // A barge-in after this clip was awaited drops it and leaves the rest of the queue to
      // the fresh drain a later say starts; do not consume those clips here.
      if (gen !== live.speechGen) break;
      if (!pcm || ctx.live.get(meeting.id) !== live) continue;
      const { stalled } = await playClip(ctx, meeting, live, pcm);
      if (stalled) {
        // The queue moves on regardless, so the say call already answered ok and the connection
        // stays Ready: this count and warn are the only trace of the line that was cut short.
        // Counted here rather than in playClip so a stalled listening tone, which plays through
        // the same code, stays a say.tone drop and not a say delivery failure.
        ctx.opts.metrics?.sayDeliveryFailed("playback_error");
        ctx.opts.log.warn("discord: speech playback stalled; clip dropped", {
          meeting_id: meeting.id,
        });
      }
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

/** How one clip's playback ended. */
interface ClipOutcome {
  /** Why the clip was not played; undefined when it was. */
  readonly failure: string | undefined;
  /** True when the safety timer is what ended the clip: the player stalled without reaching idle. */
  readonly stalled: boolean;
}

/**
 * Plays one clip and resolves when the player is idle again (or a safety timeout passes) with
 * why the clip was not played and whether the timer is what ended it. Never rejects on a player
 * failure. Serves the speech queue and the listening tone alike, so it only reports a stall;
 * each caller decides what the stall counts as.
 */
function playClip(
  ctx: PlaybackContext,
  meeting: Meeting,
  live: Live,
  pcm: Buffer,
): Promise<ClipOutcome> {
  const player = live.player as AudioPlayerLike;
  const { runtime } = ctx.opts;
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
  return new Promise((resolve) => {
    const idle = runtime.voice.PlayerIdle;
    let failure: string | undefined;
    // Set only when the safety timer is what ended the clip: the player stalled without ever
    // reaching idle or emitting error, a case no other count or log line covers (#545). A player
    // error is marked by `failed` instead, so the adapter's own listener stays its only counter.
    let stalled = false;
    const timer = setTimeout(
      () => {
        if (failure === undefined) {
          failure = "the player did not finish the clip";
          stalled = true;
        }
        done();
      },
      frames.length * OPUS_FRAME_MS + PLAYBACK_GRACE_MS,
    );
    timer.unref();
    // The player reports a broken stream here and then goes idle; the adapter's own listener
    // logs and counts it.
    function failed(err: Error): void {
      failure = err.message;
    }
    function done(): void {
      clearTimeout(timer);
      player.off(idle, done);
      player.off("error", failed);
      stream.destroy();
      resolve({ failure, stalled });
    }
    player.once(idle, done);
    player.on("error", failed);
    try {
      player.play(runtime.voice.createOpusResource(stream));
    } catch (err) {
      failure = String(err);
      ctx.opts.metrics?.sayDeliveryFailed("playback_error");
      ctx.opts.log.warn("discord: speech playback failed", {
        meeting_id: meeting.id,
        error: String(err),
      });
      done();
    }
  });
}
