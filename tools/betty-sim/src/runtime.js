import { DISCORD_CHANNELS, DISCORD_SAMPLE_RATE } from "./audio.js";
import { confineOpusBuffers } from "./opus.js";

/**
 * Loads discord.js, @discordjs/voice and opusscript on demand, so --dry-run and the unit tests
 * never require the dependencies to be installed. Mirrors quorum's src/discord/runtime.ts:
 * speech is handed to the player as ready Opus packets, because a raw PCM resource would make
 * prism-media require() opusscript's .wasm build at runtime.
 */
export async function loadDiscordRuntime() {
  const [discord, voice, opus] = await Promise.all([
    import("discord.js"),
    import("@discordjs/voice"),
    import("opusscript"),
  ]);
  const OpusScript = opus.default ?? opus;
  const { Client, GatewayIntentBits } = discord;
  // opusscript's asm.js build needs no native or .wasm file next to the tool.
  const opusOptions = { wasm: false };

  return {
    createClient: () =>
      new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildVoiceStates,
          GatewayIntentBits.GuildMessages,
          // Needed to see chat replies when a step sets wait_for_reply_ms.
          GatewayIntentBits.MessageContent,
        ],
      }),
    joinVoiceChannel: (opts) => voice.joinVoiceChannel(opts),
    entersState: (target, status, timeoutMs) => voice.entersState(target, status, timeoutMs),
    VoiceConnectionStatus: voice.VoiceConnectionStatus,
    StreamType: voice.StreamType,
    createAudioPlayer: () => voice.createAudioPlayer(),
    createAudioResource: (stream) =>
      voice.createAudioResource(stream, { inputType: voice.StreamType.Opus }),
    AudioPlayerStatus: voice.AudioPlayerStatus,
    createEncoder: () => {
      const encoder = new OpusScript(
        DISCORD_SAMPLE_RATE,
        DISCORD_CHANNELS,
        OpusScript.Application.AUDIO,
        opusOptions,
      );
      confineOpusBuffers(encoder);
      return encoder;
    },
  };
}
