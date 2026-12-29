import type { VoiceConnection } from "@discordjs/voice";
import type { Logger } from "../log.js";
import type { Metrics } from "../metrics.js";
import type { DiscordRuntime, OpusDecoderLike, OpusEncoderLike } from "./types.js";
import { DISCORD_CHANNELS, DISCORD_SAMPLE_RATE } from "../audio.js";
import { activeEgress } from "../egress/index.js";
import { EgressAssociationLostError, EgressAssociationSetupError } from "../egress/udp.js";

/**
 * What the relay recovery reports: the counter the runbook's Discord table alerts on, and the log
 * that names each re-arm. Both optional so a runtime loaded without them (tests) stays quiet.
 */
export interface RelayTelemetry {
  metrics?: Metrics;
  log?: Logger;
}

/**
 * Waits before each new setup when relays are lost in a row. The first is immediate, since one
 * dropped association is ordinary; one loss more than there are waits ends the connection.
 */
const RELAY_RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000];
/** A relay that lasted this long worked: losing it starts a new row. */
const RELAY_STABLE_MS = 60_000;

/**
 * Sets a voice connection up again when the egress proxy drops its UDP relay: Discord sends audio
 * to the relay address chosen in the handshake, and @discordjs/voice would keep the dead socket.
 * It also stays Ready, so the watchdog cannot see the loss. A replacement association that fails
 * to set up counts the same way — @discordjs/voice only forwards the error and keeps waiting for
 * IP discovery on a socket that will never answer, so without this the meeting stays live and
 * silent. Hence the connection is destroyed when the relay keeps getting lost or replaced in vain,
 * which ends the meeting instead of leaving it live and silent.
 *
 * Each counted loss is one audio gap in a meeting that stays live, so it is counted in
 * `quorum_egress_udp_relay_losses_total` (the watchdog rejoin and packet-drop counters cannot see
 * it: the connection never leaves Ready and no packet arrives to fail decoding), and each re-arm
 * logs one info line naming the delay — the recovery itself is otherwise entirely silent.
 */
function recoverLostRelay(connection: VoiceConnection, telemetry: RelayTelemetry = {}): void {
  let losses = 0;
  let setUpAt = Date.now();
  // Not in every state's type, hence Reflect. Compared by identity: a new object means a new setup.
  // If @discordjs/voice renames the field, that comparison silently stops telling them apart.
  const networking = (): unknown => Reflect.get(connection.state, "networking");
  connection.on("error", (err) => {
    const setupFailed = err instanceof EgressAssociationSetupError;
    if (setupFailed) {
      // A replacement that never came up is only ours to retry once a recovery is under way; the
      // initial join's failure is @discordjs/voice's to report through its own state machine.
      if (losses === 0) return;
    } else if (!(err instanceof EgressAssociationLostError)) {
      return;
    }
    if (Date.now() - setUpAt >= RELAY_STABLE_MS) losses = 0;
    const delay = RELAY_RETRY_DELAYS_MS[losses];
    losses += 1;
    telemetry.metrics?.egressUdpRelayLost(setupFailed ? "setup_failed" : "lost");
    if (delay === undefined) {
      connection.emit(
        "error",
        new Error(`the egress proxy dropped or failed to set up ${losses} UDP relays in a row`),
      );
      connection.destroy();
      return;
    }
    const lost = networking();
    setTimeout(() => {
      // Left, or set up again by Discord during the wait.
      if (connection.state.status === "destroyed" || networking() !== lost) return;
      setUpAt = Date.now();
      telemetry.log?.info("discord: egress UDP relay re-armed", { delay_ms: delay });
      connection.configureNetworking();
    }, delay).unref();
  });
}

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
export async function loadDiscordRuntime(telemetry: RelayTelemetry = {}): Promise<DiscordRuntime> {
  const [discord, voice, opus] = await Promise.all([
    import("discord.js"),
    import("@discordjs/voice"),
    import("opusscript"),
  ]);
  const OpusScript = opus.default;
  const { Client, GatewayIntentBits } = discord;
  const opusOptions = { wasm: false };
  const egress = activeEgress();
  return {
    createClient: ({ messageContent }) =>
      new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildVoiceStates,
          GatewayIntentBits.GuildMessages,
          ...(messageContent ? [GatewayIntentBits.MessageContent] : []),
        ],
        // discord.js types and drives this with its own undici 6, hence the wrapper and the cast.
        ...(egress ? { rest: { agent: egress.legacyDispatcher as never } } : {}),
      }) as unknown as ReturnType<DiscordRuntime["createClient"]>,
    voice: {
      joinVoiceChannel: (opts) => {
        const connection = voice.joinVoiceChannel(
          opts as Parameters<typeof voice.joinVoiceChannel>[0],
        );
        recoverLostRelay(connection, telemetry);
        return connection as unknown as ReturnType<DiscordRuntime["voice"]["joinVoiceChannel"]>;
      },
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
