import type { DiscordRuntime, OpusDecoderLike, OpusEncoderLike } from "./types.js";
import { DISCORD_CHANNELS, DISCORD_SAMPLE_RATE } from "../audio.js";

/** The scratch buffers opusscript allocates per instance, as its constructor leaves them. */
export interface OpusScratch {
  inPCM: Uint16Array;
  outPCM: Uint16Array;
  inPCMPointer: number;
  inPCMLength: number;
  outPCMPointer: number;
  outPCMLength: number;
}

/**
 * Keeps each opusscript instance inside the heap it reserved.
 *
 * opusscript 0.1.1 builds its scratch views with `HEAPU16.subarray(pointer, pointer + length)`.
 * subarray indexes uint16 elements, so the view's byteOffset is `2 * pointer`; encode() and
 * decode() hand that byteOffset to the C binding, which therefore reads and writes memory at
 * `2 * pointer` while `_malloc` reserved `[pointer, pointer + length)`. One instance usually lands
 * in unused heap, but a live meeting keeps a decoder per speaker and the speech encoder alive at
 * once, and one instance's `2 * pointer` falls inside another instance's libopus state. The
 * corrupted decoder then trips an internal libopus assertion (CELT_SET_END_BAND,
 * opus_decoder.c:492), which aborts the shared Emscripten module and makes every later encode fail
 * with "Encode error: Internal error" or "Bad argument" - so the bot goes silent.
 *
 * Re-index both views by half so their byteOffset is the pointer `_malloc` returned. The C binding's
 * low-byte/high-byte layout is unchanged; each instance just no longer reaches into its neighbours.
 */
export function confineOpusBuffers(instance: OpusScratch): void {
  const pointers = [
    instance.inPCMPointer,
    instance.inPCMLength,
    instance.outPCMPointer,
    instance.outPCMLength,
  ];
  if (!pointers.every((n) => Number.isInteger(n) && n > 0)) return;
  if (instance.inPCM.buffer !== instance.outPCM.buffer) return;
  // A future opusscript that already bases the view on the reservation needs no correction.
  if (instance.inPCM.byteOffset === instance.inPCMPointer) return;
  if (instance.inPCM.byteOffset !== instance.inPCMPointer * 2) return;
  const heap = instance.inPCM.buffer;
  if (heap.byteLength < instance.outPCMPointer + instance.outPCMLength) return;
  const half = (n: number): number => n >> 1;
  const u16 = new Uint16Array(heap);
  instance.inPCM = u16.subarray(
    half(instance.inPCMPointer),
    half(instance.inPCMPointer) + half(instance.inPCMLength),
  );
  instance.outPCM = u16.subarray(
    half(instance.outPCMPointer),
    half(instance.outPCMPointer) + half(instance.outPCMLength),
  );
}

/**
 * Loads the real discord.js, @discordjs/voice and opusscript. Loaded lazily so a quorum without
 * QUORUM_DISCORD_TOKEN_FILE never initialises them, and so a missing native DAVE module
 * (@snazzah/davey) disables Discord instead of crashing the process.
 *
 * Opus is decoded and encoded with opusscript in its pure-JavaScript (asm.js) build, so the
 * bundled quorum.mjs needs no native or .wasm file for audio on amd64 or arm64. Speech is handed to
 * @discordjs/voice as ready Opus packets (StreamType.Opus) rather than raw PCM: a raw resource
 * would make prism-media require() an Opus module at runtime, and its opusscript path loads the
 * .wasm build, which the single-file bundle does not carry.
 */
export async function loadDiscordRuntime(): Promise<DiscordRuntime> {
  const [discord, voice, opus] = await Promise.all([
    import("discord.js"),
    import("@discordjs/voice"),
    import("opusscript"),
  ]);
  const OpusScript = opus.default;
  const { Client, GatewayIntentBits } = discord;
  const opusOptions = { wasm: false };
  return {
    createClient: ({ messageContent }) =>
      new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildVoiceStates,
          GatewayIntentBits.GuildMessages,
          ...(messageContent ? [GatewayIntentBits.MessageContent] : []),
        ],
      }) as unknown as ReturnType<DiscordRuntime["createClient"]>,
    voice: {
      joinVoiceChannel: (opts) =>
        voice.joinVoiceChannel(
          opts as Parameters<typeof voice.joinVoiceChannel>[0],
        ) as unknown as ReturnType<DiscordRuntime["voice"]["joinVoiceChannel"]>,
      entersState: (target, status, timeoutMs) =>
        voice.entersState(
          target as unknown as Parameters<typeof voice.entersState>[0],
          status as Parameters<typeof voice.entersState>[1],
          timeoutMs,
        ),
      Status: voice.VoiceConnectionStatus,
      AfterSilence: voice.EndBehaviorType.AfterSilence,
      createAudioPlayer: () =>
        voice.createAudioPlayer() as unknown as ReturnType<
          DiscordRuntime["voice"]["createAudioPlayer"]
        >,
      createOpusResource: (stream) =>
        voice.createAudioResource(stream, { inputType: voice.StreamType.Opus }),
      PlayerIdle: voice.AudioPlayerStatus.Idle,
    },
    createDecoder: (): OpusDecoderLike => {
      const dec = new OpusScript(
        DISCORD_SAMPLE_RATE,
        DISCORD_CHANNELS,
        OpusScript.Application.VOIP,
        opusOptions,
      );
      confineOpusBuffers(dec as unknown as OpusScratch);
      return { decode: (p) => dec.decode(p), delete: () => dec.delete() };
    },
    createEncoder: (): OpusEncoderLike => {
      const enc = new OpusScript(
        DISCORD_SAMPLE_RATE,
        DISCORD_CHANNELS,
        OpusScript.Application.AUDIO,
        opusOptions,
      );
      confineOpusBuffers(enc as unknown as OpusScratch);
      return { encode: (p, frameSize) => enc.encode(p, frameSize), delete: () => enc.delete() };
    },
  };
}
