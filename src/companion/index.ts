import { readSecretFile, type Config } from "../config.js";
import { Transcriber } from "../transcribe.js";
import type { Logger } from "../log.js";
import type { Metrics } from "../metrics.js";
import { TtsClient } from "../tts.js";
import { CompanionAdapter } from "./adapter.js";

/**
 * The companion platform is always registered: it only listens on quorum's own loopback HTTP
 * surface. Without QUORUM_TRANSCRIBE_URL a companion join answers platform_unavailable, unless
 * QUORUM_COMPANION_TEXT_SEGMENTS is set (a companion that transcribes on the person's own
 * computer needs no transcription service). With QUORUM_TTS_URL, a meeting joined with
 * speech_allowed can speak through the companion.
 */
export function companionAdapter(config: Config, log: Logger, metrics?: Metrics): CompanionAdapter {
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
  return new CompanionAdapter({ config, log, transcriber, tts, ...(metrics ? { metrics } : {}) });
}
