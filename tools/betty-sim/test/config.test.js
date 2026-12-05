import assert from "node:assert/strict";
import test from "node:test";
import {
  ConfigError,
  DEFAULT_TTS_URL,
  loadConfig,
  parseEnv,
  resolveToken,
  tokenKeyFor,
} from "../src/config.js";

const BASE = {
  GUILD_ID: "111111111111111111",
  VOICE_CHANNEL_ID: "222222222222222222",
  TEXT_CHANNEL_ID: "333333333333333333",
  DISCORD_TOKEN: "shared-token",
};

test("parses comments, export prefixes and quotes", () => {
  const env = parseEnv(
    [
      "# a comment",
      "",
      "PLAIN=value",
      'export EXPORTED="quoted value"',
      "SINGLE='single value'",
      "INLINE=value # trailing comment",
      'HASH_IN_QUOTES="value # kept"',
    ].join("\n"),
  );
  assert.deepEqual(env, {
    PLAIN: "value",
    EXPORTED: "quoted value",
    SINGLE: "single value",
    INLINE: "value",
    HASH_IN_QUOTES: "value # kept",
  });
});

test("loads the required ids and defaults the TTS URL", () => {
  const config = loadConfig(BASE);
  assert.equal(config.guildId, BASE.GUILD_ID);
  assert.equal(config.voiceChannelId, BASE.VOICE_CHANNEL_ID);
  assert.equal(config.textChannelId, BASE.TEXT_CHANNEL_ID);
  assert.equal(config.ttsUrl, DEFAULT_TTS_URL);
  assert.equal(config.ttsEnabled, false);
  assert.equal(config.fallbackToken, "shared-token");
  assert.equal(config.replyVoice, "bot");
});

test("REPLY_VOICE selects which voice speakers count as replies", () => {
  assert.equal(loadConfig({ ...BASE, REPLY_VOICE: "any" }).replyVoice, "any");
  assert.equal(loadConfig({ ...BASE, REPLY_VOICE: "off" }).replyVoice, "off");
  assert.throws(() => loadConfig({ ...BASE, REPLY_VOICE: "everyone" }), /REPLY_VOICE/);
});

test("enables TTS when TTS_TOKEN is present and honors TTS_URL", () => {
  const config = loadConfig({ ...BASE, TTS_TOKEN: "k", TTS_URL: "http://tts.local/" });
  assert.equal(config.ttsEnabled, true);
  assert.equal(config.ttsUrl, "http://tts.local/");
});

test("rejects missing and non-numeric ids without echoing values", () => {
  const withoutGuild = { ...BASE };
  delete withoutGuild.GUILD_ID;
  assert.throws(() => loadConfig(withoutGuild), /missing GUILD_ID/);
  assert.throws(() => loadConfig({ ...BASE, GUILD_ID: "not-an-id" }), /numeric Discord id/);
  assert.throws(() => loadConfig({ ...BASE, GUILD_ID: "x".repeat(60) }), ConfigError);
});

test("derives stable env keys from speaker names", () => {
  assert.equal(tokenKeyFor("Alice"), "DISCORD_TOKEN_ALICE");
  assert.equal(tokenKeyFor("Alice Smith"), "DISCORD_TOKEN_ALICE_SMITH");
  assert.equal(tokenKeyFor("bob-2"), "DISCORD_TOKEN_BOB_2");
});

test("prefers a speaker token, then the shared one, then nothing", () => {
  const env = { ...BASE, DISCORD_TOKEN_ALICE: "alice-token" };
  assert.deepEqual(resolveToken(env, "Alice"), {
    token: "alice-token",
    source: "DISCORD_TOKEN_ALICE",
  });
  assert.deepEqual(resolveToken(env, "Bob"), { token: "shared-token", source: "DISCORD_TOKEN" });
  assert.deepEqual(resolveToken({}, "Bob"), { token: undefined, source: undefined });
});
