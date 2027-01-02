import { describe, expect, it } from "vitest";
import {
  DEFAULT_JOIN_NOTICE,
  DEFAULT_TRANSCRIBE_HOTWORDS,
  DEFAULTS,
  loadConfig,
  parseListen,
  readSecretFile,
} from "../src/config.js";
import { QuorumError } from "../src/errors.js";
import { clearSecrets, redact } from "../src/log.js";
import { tempDir, writeSecret } from "./helpers/harness.js";

describe("loadConfig: QUORUM_ZOOM_HOSTED_DOMAINS", () => {
  it("defaults to the LFX host only", () => {
    expect(loadConfig({}).zoomHostedDomains).toEqual(["zoom-lfx.platform.linuxfoundation.org"]);
  });

  it("an explicitly empty value turns the branch off", () => {
    expect(loadConfig({ QUORUM_ZOOM_HOSTED_DOMAINS: "" }).zoomHostedDomains).toEqual([]);
  });

  it("reads a comma-separated list and rejects an unsafe entry", () => {
    expect(
      loadConfig({ QUORUM_ZOOM_HOSTED_DOMAINS: "a.example.org, *.b.example.org" })
        .zoomHostedDomains,
    ).toEqual(["a.example.org", "*.b.example.org"]);
    expect(() => loadConfig({ QUORUM_ZOOM_HOSTED_DOMAINS: "127.0.0.1" })).toThrow(
      /QUORUM_ZOOM_HOSTED_DOMAINS/,
    );
  });
});

describe("loadConfig", () => {
  it("uses the contract defaults", () => {
    const c = loadConfig({});
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(8765);
    expect(c.chatMaxChars).toBe(2000);
    expect(c.transcriptBuffer).toBe(DEFAULTS.transcriptBuffer);
    expect(c.transcribeHotwords).toContain("pull request");
    // "leave" first so it lands right after the name hint: further down the list
    // "<name> leave." is heard as a surname ("Betty leave." as "Betty Lee").
    expect(c.transcribeHotwords.slice(0, 2)).toEqual(["leave", "pull request"]);
    expect(c.discordSilenceMs).toBe(500);
    expect(c.discordCommands).toBe("guild");
    expect(c.vexaVoiceDefault).toBe(false);
    expect(c.vexaUrl).toBeUndefined();
    expect(c.maxMeetings).toBe(20);
  });

  it("reads QUORUM_MAX_MEETINGS and refuses a non-positive cap", () => {
    expect(loadConfig({ QUORUM_MAX_MEETINGS: "3" }).maxMeetings).toBe(3);
    expect(() => loadConfig({ QUORUM_MAX_MEETINGS: "0" })).toThrow(/QUORUM_MAX_MEETINGS/);
    expect(() => loadConfig({ QUORUM_MAX_MEETINGS: "many" })).toThrow(/QUORUM_MAX_MEETINGS/);
  });

  it("reads QUORUM_SSE_STALL_DEADLINE_MS, with 0 turning the drop off", () => {
    expect(loadConfig({}).sseStallDeadlineMs).toBe(30_000);
    expect(loadConfig({ QUORUM_SSE_STALL_DEADLINE_MS: "250" }).sseStallDeadlineMs).toBe(250);
    expect(loadConfig({ QUORUM_SSE_STALL_DEADLINE_MS: "0" }).sseStallDeadlineMs).toBe(0);
    expect(() => loadConfig({ QUORUM_SSE_STALL_DEADLINE_MS: "-1" })).toThrow(
      /QUORUM_SSE_STALL_DEADLINE_MS/,
    );
    expect(() => loadConfig({ QUORUM_SSE_STALL_DEADLINE_MS: "soon" })).toThrow(
      /QUORUM_SSE_STALL_DEADLINE_MS/,
    );
  });

  it("defaults Discord noise suppression to RNNoise, with the gate settings kept", () => {
    expect(loadConfig({})).toMatchObject({
      noiseSuppression: "rnnoise",
      noiseThreshold: 500,
      noiseHangoverMs: 300,
      noiseHighpassHz: 0,
      noiseFloorRatio: 0,
      noiseStatsIntervalS: 60,
    });
  });

  it("reads the noise suppression switches and rejects an unknown mode", () => {
    expect(
      loadConfig({
        QUORUM_NOISE_SUPPRESSION: "rnnoise",
        QUORUM_NOISE_THRESHOLD: "800",
        QUORUM_NOISE_HANGOVER_MS: "500",
        QUORUM_NOISE_HIGHPASS_HZ: "80",
        QUORUM_NOISE_FLOOR_RATIO: "2.5",
        QUORUM_NOISE_STATS_INTERVAL_S: "0",
      }),
    ).toMatchObject({
      noiseSuppression: "rnnoise",
      noiseThreshold: 800,
      noiseHangoverMs: 500,
      noiseHighpassHz: 80,
      noiseFloorRatio: 2.5,
      noiseStatsIntervalS: 0,
    });
    expect(loadConfig({ QUORUM_NOISE_SUPPRESSION: "off" }).noiseSuppression).toBe("off");
    expect(loadConfig({ QUORUM_NOISE_SUPPRESSION: "GATE" }).noiseSuppression).toBe("gate");
    expect(() => loadConfig({ QUORUM_NOISE_SUPPRESSION: "silero" })).toThrow(
      /QUORUM_NOISE_SUPPRESSION/,
    );
  });

  it("defaults the speech, leave and early transcription settings", () => {
    expect(loadConfig({})).toMatchObject({
      ttsCacheMaxBytes: 33_554_432,
      leaveDrainTimeoutMs: 8000,
      companionTranscribeBacklogMax: 20,
      sayPrewarmMaxLines: 32,
      sayPollMs: 200,
      companionEarlyMs: 100,
      companionConnectedMs: 5000,
      companionToneTtlMs: 4000,
      companionWatchdogS: 300,
      discordAudioWatchdogS: 90,
      discordGatewayGraceS: 30,
      discordPlaybackGraceMs: 5000,
      transcribeModel: "whisper-1",
      ttsModel: "tts-1",
    });
  });

  it("reads the transcription and speech model names, trimmed, and a blank keeps the default", () => {
    expect(
      loadConfig({
        QUORUM_TRANSCRIBE_MODEL: " vllm/Qwen3-ASR-1.7B ",
        QUORUM_TTS_MODEL: "vllm/kokoro",
      }),
    ).toMatchObject({ transcribeModel: "vllm/Qwen3-ASR-1.7B", ttsModel: "vllm/kokoro" });
    expect(loadConfig({ QUORUM_TRANSCRIBE_MODEL: " ", QUORUM_TTS_MODEL: "" })).toMatchObject({
      transcribeModel: "whisper-1",
      ttsModel: "tts-1",
    });
  });

  it("reads the voice watchdog override, and 0 turns it off", () => {
    expect(loadConfig({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "30" }).discordAudioWatchdogS).toBe(30);
    expect(loadConfig({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0" }).discordAudioWatchdogS).toBe(0);
    expect(loadConfig({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.2" }).discordAudioWatchdogS).toBe(0.2);
    expect(() => loadConfig({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "-1" })).toThrow(
      /QUORUM_DISCORD_AUDIO_WATCHDOG_S must be a non-negative number/,
    );
    expect(() => loadConfig({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "x" })).toThrow(
      /QUORUM_DISCORD_AUDIO_WATCHDOG_S/,
    );
  });

  it("reads the companion watchdog override, and 0 turns it off", () => {
    expect(loadConfig({ QUORUM_COMPANION_WATCHDOG_S: "30" }).companionWatchdogS).toBe(30);
    expect(loadConfig({ QUORUM_COMPANION_WATCHDOG_S: "0" }).companionWatchdogS).toBe(0);
    expect(() => loadConfig({ QUORUM_COMPANION_WATCHDOG_S: "-1" })).toThrow(
      /QUORUM_COMPANION_WATCHDOG_S must be a non-negative integer/,
    );
    expect(() => loadConfig({ QUORUM_COMPANION_WATCHDOG_S: "1.5" })).toThrow(
      /QUORUM_COMPANION_WATCHDOG_S/,
    );
  });

  it("reads the gateway grace override, and 0 turns it off", () => {
    expect(loadConfig({ QUORUM_DISCORD_GATEWAY_GRACE_S: "5" }).discordGatewayGraceS).toBe(5);
    expect(loadConfig({ QUORUM_DISCORD_GATEWAY_GRACE_S: "0" }).discordGatewayGraceS).toBe(0);
    expect(() => loadConfig({ QUORUM_DISCORD_GATEWAY_GRACE_S: "-1" })).toThrow(
      /QUORUM_DISCORD_GATEWAY_GRACE_S must be a non-negative number/,
    );
  });

  it("reads the playback grace override, and fractions shrink it for tests", () => {
    expect(loadConfig({ QUORUM_DISCORD_PLAYBACK_GRACE_MS: "100" }).discordPlaybackGraceMs).toBe(
      100,
    );
    expect(loadConfig({ QUORUM_DISCORD_PLAYBACK_GRACE_MS: "0.5" }).discordPlaybackGraceMs).toBe(
      0.5,
    );
    expect(() => loadConfig({ QUORUM_DISCORD_PLAYBACK_GRACE_MS: "-1" })).toThrow(
      /QUORUM_DISCORD_PLAYBACK_GRACE_MS must be a non-negative number of milliseconds/,
    );
    expect(() => loadConfig({ QUORUM_DISCORD_PLAYBACK_GRACE_MS: "x" })).toThrow(
      /QUORUM_DISCORD_PLAYBACK_GRACE_MS/,
    );
  });

  it("reads the metrics watch interval, and 0 turns the watcher off", () => {
    expect(loadConfig({}).metricsWatchS).toBe(30);
    expect(loadConfig({ QUORUM_METRICS_WATCH_S: "5" }).metricsWatchS).toBe(5);
    expect(loadConfig({ QUORUM_METRICS_WATCH_S: "0" }).metricsWatchS).toBe(0);
    expect(loadConfig({ QUORUM_METRICS_WATCH_S: "0.2" }).metricsWatchS).toBe(0.2);
    expect(() => loadConfig({ QUORUM_METRICS_WATCH_S: "-1" })).toThrow(
      /QUORUM_METRICS_WATCH_S must be a non-negative number/,
    );
    expect(() => loadConfig({ QUORUM_METRICS_WATCH_S: "x" })).toThrow(/QUORUM_METRICS_WATCH_S/);
  });

  it("reads the SSE heartbeat interval, fractions included", () => {
    expect(loadConfig({}).sseHeartbeatS).toBe(15);
    expect(loadConfig({ QUORUM_SSE_HEARTBEAT_S: "5" }).sseHeartbeatS).toBe(5);
    expect(loadConfig({ QUORUM_SSE_HEARTBEAT_S: "0.2" }).sseHeartbeatS).toBe(0.2);
    expect(() => loadConfig({ QUORUM_SSE_HEARTBEAT_S: "0" })).toThrow(
      /QUORUM_SSE_HEARTBEAT_S must be a positive number/,
    );
    expect(() => loadConfig({ QUORUM_SSE_HEARTBEAT_S: "-1" })).toThrow(
      /QUORUM_SSE_HEARTBEAT_S must be a positive number/,
    );
    expect(() => loadConfig({ QUORUM_SSE_HEARTBEAT_S: "x" })).toThrow(/QUORUM_SSE_HEARTBEAT_S/);
  });

  it("reads the speech, leave and early transcription overrides", () => {
    expect(
      loadConfig({
        QUORUM_TTS_CACHE_MAX_BYTES: "1024",
        QUORUM_LEAVE_DRAIN_TIMEOUT_MS: "0",
        QUORUM_SAY_PREWARM_MAX_LINES: "4",
        QUORUM_SAY_POLL_MS: "50",
        QUORUM_COMPANION_EARLY_MS: "0",
      }),
    ).toMatchObject({
      ttsCacheMaxBytes: 1024,
      leaveDrainTimeoutMs: 0,
      sayPrewarmMaxLines: 4,
      sayPollMs: 50,
      companionEarlyMs: 0,
    });
    expect(loadConfig({ QUORUM_COMPANION_EARLY_MS: "250" }).companionEarlyMs).toBe(250);
    expect(
      loadConfig({ QUORUM_COMPANION_CONNECTED_MS: "9000", QUORUM_COMPANION_TONE_TTL_MS: "1500" }),
    ).toMatchObject({ companionConnectedMs: 9000, companionToneTtlMs: 1500 });
  });

  it("defaults to neutral hotwords: the removal phrase and general meeting vocabulary, not one consumer's jargon", () => {
    const words = loadConfig({}).transcribeHotwords;
    expect(words.join(", ")).toBe(DEFAULT_TRANSCRIBE_HOTWORDS);
    // "leave" first: it follows the always-sent name hint, so "<name> leave." is not heard
    // as a surname. The rest is vocabulary any software meeting says, not hive's project
    // vocabulary: no repo names, no attendant persona, no project jargon.
    expect(words.slice(0, 2)).toEqual(["leave", "pull request"]);
    for (const w of ["PR", "issue", "docs", "Kubernetes", "RFC"]) {
      expect(words).toContain(w);
    }
    for (const hive of [
      "Betty",
      "hive",
      "hive queue",
      "board pressure",
      "crux",
      "dibs",
      "homebrew-hive",
      "hotshot",
      "pluk",
      "promptargs",
      "rationguard",
      "quorum",
      "vexa",
      "quorum-companion",
      "KubeCon",
      "CNCF",
      "Spektacular",
      "Spek",
      "Plaud",
      "inbox",
      "spoke",
      "hub",
    ]) {
      expect(words).not.toContain(hive);
    }
    expect(loadConfig({ QUORUM_TRANSCRIBE_HOTWORDS: "alpha, beta" }).transcribeHotwords).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("reads overrides and trims trailing slashes", () => {
    const c = loadConfig({
      QUORUM_LISTEN: "0.0.0.0:9000",
      QUORUM_VEXA_URL: "http://vexa:8000///",
      QUORUM_TRANSCRIBE_URL: "http://stt/",
      QUORUM_CHAT_MAX_CHARS: "500",
      QUORUM_DISCORD_COMMANDS: "global",
      QUORUM_DISCORD_COMMAND_NAME: "notes",
      QUORUM_VEXA_VOICE: "yes",
      QUORUM_LOG_LEVEL: "debug",
      QUORUM_TOKEN_FILE: " /t ",
    });
    expect(c).toMatchObject({
      host: "0.0.0.0",
      port: 9000,
      vexaUrl: "http://vexa:8000",
      transcribeUrl: "http://stt",
      chatMaxChars: 500,
      discordCommands: "global",
      discordCommandName: "notes",
      vexaVoiceDefault: true,
      logLevel: "debug",
      tokenFile: "/t",
    });
    expect(loadConfig({ QUORUM_VEXA_VOICE: "off" }).vexaVoiceDefault).toBe(false);
    expect(loadConfig({}).discordCommandName).toBe("hive");
    expect(loadConfig({}).logLevel).toBe("info");
    expect(loadConfig({ QUORUM_LOG_LEVEL: " " }).logLevel).toBe("info");
  });

  it.each([
    [{ QUORUM_CHAT_MAX_CHARS: "0" }, /positive integer/],
    [{ QUORUM_CHAT_MAX_CHARS: "1.5" }, /positive integer/],
    [{ QUORUM_DISCORD_COMMANDS: "some" }, /guild, global or off/],
    [{ QUORUM_DISCORD_COMMAND_NAME: "Notes" }, /QUORUM_DISCORD_COMMAND_NAME must be/],
    [{ QUORUM_DISCORD_COMMAND_NAME: "take notes" }, /lowercase letters/],
    [{ QUORUM_DISCORD_COMMAND_NAME: "x".repeat(33) }, /1-32/],
    [{ QUORUM_VEXA_VOICE: "maybe" }, /true or false/],
    [{ QUORUM_LISTEN: "nope" }, /host:port/],
    [{ QUORUM_LOG_LEVEL: "warning" }, /QUORUM_LOG_LEVEL must be debug, info, warn or error/],
    [
      { QUORUM_COMPANION_EARLY_MS: "-1" },
      /QUORUM_COMPANION_EARLY_MS must be a non-negative integer/,
    ],
    [{ QUORUM_COMPANION_EARLY_MS: "1.5" }, /non-negative integer/],
    [{ QUORUM_COMPANION_EARLY_MS: "soon" }, /non-negative integer/],
    [{ QUORUM_LEAVE_DRAIN_TIMEOUT_MS: "-5" }, /non-negative integer/],
    [{ QUORUM_TTS_CACHE_MAX_BYTES: "0" }, /positive integer/],
    [{ QUORUM_SAY_PREWARM_MAX_LINES: "0" }, /positive integer/],
    [{ QUORUM_SAY_POLL_MS: "0" }, /positive integer/],
    [{ QUORUM_JOIN_NOTICE: "x".repeat(2001) }, /QUORUM_JOIN_NOTICE is 2001 characters/],
  ])("rejects %j", (env, msg) => {
    expect(() => loadConfig(env)).toThrow(msg);
  });
});

describe("loadConfig: QUORUM_JOIN_NOTICE", () => {
  it("defaults to the notice floor: on, with the default text", () => {
    expect(loadConfig({}).joinNotice).toBe(DEFAULT_JOIN_NOTICE);
  });

  it("reads a replacement text, trimmed", () => {
    expect(loadConfig({ QUORUM_JOIN_NOTICE: "  This call is transcribed.  " }).joinNotice).toBe(
      "This call is transcribed.",
    );
  });

  it.each(["off", "none", "false", "no", "0", "OFF", ""])("suppresses the notice with %j", (v) => {
    expect(loadConfig({ QUORUM_JOIN_NOTICE: v }).joinNotice).toBeUndefined();
  });

  it("accepts a notice up to QUORUM_CHAT_MAX_CHARS", () => {
    const env = { QUORUM_CHAT_MAX_CHARS: "10", QUORUM_JOIN_NOTICE: "0123456789" };
    expect(loadConfig(env).joinNotice).toBe("0123456789");
    expect(() => loadConfig({ ...env, QUORUM_JOIN_NOTICE: "0123456789x" })).toThrow(
      /QUORUM_JOIN_NOTICE/,
    );
  });
});

describe("loadConfig: QUORUM_LISTEN_SCOPE", () => {
  it("defaults to the host posture: unset, so an off-loopback listen warns", () => {
    expect(loadConfig({}).listenScope).toBeUndefined();
  });

  it("reads pod and refuses an unknown scope", () => {
    expect(loadConfig({ QUORUM_LISTEN_SCOPE: "pod" }).listenScope).toBe("pod");
    expect(() => loadConfig({ QUORUM_LISTEN_SCOPE: "cluster" })).toThrow(/QUORUM_LISTEN_SCOPE/);
    // Empty reads as unset, like every other optional variable.
    expect(loadConfig({ QUORUM_LISTEN_SCOPE: "" }).listenScope).toBeUndefined();
  });
});

describe("parseListen", () => {
  it.each([
    ["127.0.0.1:8765", "127.0.0.1", 8765],
    [":9000", "127.0.0.1", 9000],
    ["[::1]:8080", "::1", 8080],
    ["localhost:0", "localhost", 0],
  ])("%s", (raw, host, port) => {
    expect(parseListen(raw)).toEqual({ host, port });
  });

  it("rejects ports out of range", () => {
    expect(() => parseListen("h:70000")).toThrow();
  });
});

describe("readSecretFile", () => {
  it("reads, trims and registers the secret for redaction", () => {
    clearSecrets();
    const p = writeSecret(tempDir(), "k", "s3cret-value");
    expect(readSecretFile(p, "key")).toBe("s3cret-value");
    expect(redact("x s3cret-value y")).toBe("x [redacted] y");
    clearSecrets();
  });

  it.each([
    [undefined, /not configured/],
    ["/does/not/exist", /cannot be read/],
  ])("fails with platform_unavailable for %s", (p, msg) => {
    try {
      readSecretFile(p, "key");
      expect.unreachable();
    } catch (err) {
      expect((err as QuorumError).code).toBe("platform_unavailable");
      expect((err as Error).message).toMatch(msg);
    }
  });

  it("rejects an empty file", () => {
    const p = writeSecret(tempDir(), "k", "   ");
    expect(() => readSecretFile(p, "key")).toThrow(/empty/);
  });
});
