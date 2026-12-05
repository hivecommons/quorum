import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { connect } from "../src/bot.js";

const CONFIG = { guildId: "111111", voiceChannelId: "222222" };
const silent = { info() {}, warn() {}, debug() {} };

/**
 * A runtime whose joinVoiceChannel keeps connections the way @discordjs/voice does: one per
 * (group, guild) in the process, group "default" when none is given, and an existing one handed
 * back to a later join. Each connection remembers the bot that opened it and its one player.
 */
function fakeRuntime(userIds) {
  const connections = new Map();
  const clients = [...userIds];
  return {
    connections,
    createClient() {
      const client = new EventEmitter();
      const id = clients.shift();
      client.login = async () => {
        client.user = { id };
        setImmediate(() => client.emit("ready"));
      };
      client.destroy = () => {};
      client.guilds = {
        fetch: async () => ({
          voiceAdapterCreator: { botId: id },
          channels: { fetch: async () => ({ isVoiceBased: () => true }) },
        }),
      };
      return client;
    },
    joinVoiceChannel(opts) {
      const key = `${opts.group ?? "default"}:${opts.guildId}`;
      let connection = connections.get(key);
      if (!connection) {
        connection = {
          botId: opts.adapterCreator.botId,
          player: undefined,
          subscribe(player) {
            this.player = player;
          },
          destroy() {},
        };
        connections.set(key, connection);
      }
      return connection;
    },
    entersState: async () => {},
    VoiceConnectionStatus: { Ready: "ready" },
    createAudioPlayer: () => ({}),
  };
}

test("three bots in one process each get their own voice connection and player", async () => {
  const runtime = fakeRuntime(["900001", "900002", "900003"]);
  const participants = [];
  for (const source of ["DISCORD_TOKEN_ALEX", "DISCORD_TOKEN_SAM", "DISCORD_TOKEN_KIM"]) {
    const group = { token: `fake-${source}`, source, speakers: [source] };
    participants.push(await connect(runtime, CONFIG, group, true, silent));
  }
  const connections = participants.map((p) => p.connection);
  assert.equal(new Set(connections).size, 3, "every bot must have a connection of its own");
  // Each bot's audio goes out on the connection its own bot opened, so Discord attributes it to
  // that bot, and each bot's player stays subscribed.
  assert.deepEqual(connections.map((c) => c.botId), ["900001", "900002", "900003"]);
  for (const p of participants) assert.equal(p.connection.player, p.player);
});
