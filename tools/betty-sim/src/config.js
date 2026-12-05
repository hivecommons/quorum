import { readFileSync } from "node:fs";

/**
 * Config comes only from the env file named on the command line. Nothing is hardcoded and no
 * token value is ever put in an error message, a log line, or a dry-run report.
 */

export const DEFAULT_TTS_URL = "https://tts-gw.hivecommons.dev";
/** Discord snowflakes are decimal ids; this rejects pasted URLs and token material. */
const SNOWFLAKE = /^\d{5,25}$/;
const ENV_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
/** Which non-simulated voice speakers count as a reply to a line addressed to Betty. */
export const REPLY_VOICE_MODES = new Set(["bot", "any", "off"]);

export class ConfigError extends Error {}

/** Parses KEY=VALUE lines: `#` comments, `export` prefixes, and single or double quotes. */
export function parseEnv(text) {
  const env = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = ENV_LINE.exec(line);
    if (!match) continue;
    const [, key, rest] = match;
    let value = rest.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    env[key] = value;
  }
  return env;
}

export function readEnvFile(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ConfigError(`cannot read env file at ${path}: ${err.code ?? err.message}`);
  }
  return parseEnv(text);
}

/** Env key holding a speaker's own bot token, e.g. Alice -> DISCORD_TOKEN_ALICE. */
export function tokenKeyFor(speaker) {
  return `DISCORD_TOKEN_${speaker.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
}

function required(env, key) {
  const value = env[key];
  if (!value) throw new ConfigError(`missing ${key} in env file`);
  return value;
}

function snowflake(env, key) {
  const value = required(env, key);
  if (!SNOWFLAKE.test(value)) {
    throw new ConfigError(`${key} must be a numeric Discord id`);
  }
  return value;
}

/** Validates presence of the required keys and returns a config with no token values exposed. */
export function loadConfig(env) {
  const ttsToken = env.TTS_TOKEN || undefined;
  const ttsUrl = env.TTS_URL || DEFAULT_TTS_URL;
  const replyVoice = env.REPLY_VOICE || "bot";
  if (!REPLY_VOICE_MODES.has(replyVoice)) {
    throw new ConfigError(`REPLY_VOICE must be one of bot, any, off (got "${replyVoice}")`);
  }
  return {
    guildId: snowflake(env, "GUILD_ID"),
    voiceChannelId: snowflake(env, "VOICE_CHANNEL_ID"),
    textChannelId: snowflake(env, "TEXT_CHANNEL_ID"),
    /** Token used for any speaker without its own DISCORD_TOKEN_<NAME>. */
    fallbackToken: env.DISCORD_TOKEN || undefined,
    ttsUrl,
    ttsToken,
    /** Without a TTS token, voice steps are posted to chat instead of spoken. */
    ttsEnabled: Boolean(ttsToken),
    /**
     * Voice replies count toward expectations. "bot" (default) accepts any non-simulated bot in
     * the voice channel, which is how Betty appears; "any" also accepts humans (only safe when
     * the room holds just the sim and Betty); "off" scores chat replies only.
     */
    replyVoice,
  };
}

/**
 * The token a speaker uses: its own DISCORD_TOKEN_<NAME> first, then the shared DISCORD_TOKEN.
 * Returns the key it came from too, so logs can say which var is in play without printing it.
 */
export function resolveToken(env, speaker) {
  const own = tokenKeyFor(speaker);
  if (env[own]) return { token: env[own], source: own };
  if (env.DISCORD_TOKEN) return { token: env.DISCORD_TOKEN, source: "DISCORD_TOKEN" };
  return { token: undefined, source: undefined };
}
