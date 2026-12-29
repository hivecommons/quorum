import type { AdapterFactory } from "../app.js";
import { readSecretFile } from "../config.js";
import { errorText } from "../errors.js";
import { DiscordAdapter } from "./adapter.js";
import { loadDiscordRuntime, type RelayTelemetry } from "./runtime.js";
import { Transcriber } from "../transcribe.js";
import { TtsClient } from "../tts.js";
import type { DiscordRuntime } from "./types.js";

/**
 * Wires the Discord adapter when QUORUM_DISCORD_TOKEN_FILE is set. Login runs in the background;
 * until the gateway is ready (or if login fails) Discord tools answer platform_unavailable.
 */
export function discordAdapters(
  load: (telemetry: RelayTelemetry) => Promise<DiscordRuntime> = loadDiscordRuntime,
): AdapterFactory {
  return async ({ config, registry, log, metrics }) => {
    if (!config.discordTokenFile) {
      return {};
    }
    let token: string;
    let runtime: DiscordRuntime;
    try {
      token = readSecretFile(config.discordTokenFile, "QUORUM_DISCORD_TOKEN_FILE");
      // The relay-recovery telemetry: each lost or unreplaced egress UDP relay is counted and each
      // re-armed connection logged, so a flapping proxy moves a runbook signal.
      runtime = await load({ metrics, log });
    } catch (err) {
      log.error("discord disabled", { error: errorText(err) });
      return {};
    }
    const transcriber = config.transcribeUrl
      ? new Transcriber({
          url: config.transcribeUrl,
          token: () =>
            config.transcribeTokenFile
              ? readSecretFile(config.transcribeTokenFile, "QUORUM_TRANSCRIBE_TOKEN_FILE")
              : undefined,
          ...(config.transcribeLanguage ? { language: config.transcribeLanguage } : {}),
          model: config.transcribeModel,
          timeoutMs: config.transcribeTimeoutMs,
          ...(metrics ? { metrics } : {}),
          hotwords: config.transcribeHotwords,
          retry: {
            maxAttempts: config.transcribeMaxAttempts,
            backoffBaseMs: config.transcribeBackoffBaseMs,
            backoffMaxMs: config.transcribeBackoffMaxMs,
          },
        })
      : undefined;
    const tts = config.ttsUrl
      ? new TtsClient({
          url: config.ttsUrl,
          token: () =>
            config.ttsTokenFile
              ? readSecretFile(config.ttsTokenFile, "QUORUM_TTS_TOKEN_FILE")
              : undefined,
          model: config.ttsModel,
          timeoutMs: config.ttsTimeoutMs,
          ...(metrics ? { metrics } : {}),
        })
      : undefined;
    const adapter = new DiscordAdapter({
      runtime,
      registry,
      log,
      config,
      transcriber,
      tts,
      ...(metrics ? { metrics } : {}),
    });
    adapter.start(token).catch((err: unknown) => {
      log.error("discord login failed; Discord tools answer platform_unavailable", {
        error: errorText(err),
      });
    });
    return { discord: adapter };
  };
}
