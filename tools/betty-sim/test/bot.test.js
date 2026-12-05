import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { runScenario } from "../src/bot.js";
import { parseScenario } from "../src/scenario.js";

/**
 * Three simulated participants, three bot tokens, three Discord users - the live shape behind
 * hivecommons/quorum#128. @discordjs/voice keys its connection registry by (group, guildId) and
 * every client defaults to group "default", so these fakes model that reuse: a second join without
 * its own group gets the first connection back, and every player subscribed to it competes for the
 * one SSRC. Each speaker's audio must go out on its own connection.
 */

const GUILD = "111111111111111111";
const VOICE_CHANNEL = "222222222222222222";
const TEXT_CHANNEL = "333333333333333333";

/** A distinct sample value per Kokoro voice, so playback can be traced back to its speaker. */
const VOICE_SAMPLE = { af_heart: 1001, am_michael: 1002, bf_emma: 1003 };
const SAMPLES = 480; // 20 ms at 24 kHz mono

function pcmFor(voice) {
  const b = Buffer.alloc(SAMPLES * 2);
  for (let i = 0; i < SAMPLES; i++) b.writeInt16LE(VOICE_SAMPLE[voice] ?? 1000, i * 2);
  return b;
}

class FakeConnection {
  constructor(group) {
    this.group = group;
    this.destroyed = false;
    this.players = [];
    /** One buffer per played clip, in order. */
    this.played = [];
  }
  subscribe(player) {
    this.players.push(player);
    player.connection = this;
    return {};
  }
  destroy() {
    this.destroyed = true;
  }
}

class FakePlayer extends EventEmitter {
  constructor() {
    super();
    this.connection = undefined;
  }
  play(resource) {
    const chunks = [];
    resource.on("data", (chunk) => chunks.push(chunk));
    resource.on("end", () => {
      this.connection?.played.push(Buffer.concat(chunks));
      setTimeout(() => this.emit("idle"), 0);
    });
    resource.resume();
  }
  stop() {
    this.emit("idle");
  }
}

class FakeClient extends EventEmitter {
  constructor(id) {
    super();
    this.user = { id };
    this.destroyed = false;
    this.channels = {
      fetch: async (id) =>
        id === TEXT_CHANNEL ? { isTextBased: () => true, send: async () => ({}) } : null,
    };
    this.guilds = {
      fetch: async () => ({
        voiceAdapterCreator: { fake: true },
        members: { me: { setNickname: async () => undefined } },
        channels: {
          fetch: async (id) => (id === VOICE_CHANNEL ? { isVoiceBased: () => true } : null),
        },
      }),
    };
  }
  login(token) {
    this.token = token;
    setTimeout(() => this.emit("ready"), 0);
    return Promise.resolve(token);
  }
  destroy() {
    this.destroyed = true;
  }
}

/** Models @discordjs/voice: same (group, guildId) returns the live connection. */
function fakeRuntime() {
  const clients = [];
  const connections = [];
  let nextUserId = 700001;
  return {
    clients,
    connections,
    createClient: () => {
      const client = new FakeClient(String(nextUserId++));
      clients.push(client);
      return client;
    },
    joinVoiceChannel: (opts) => {
      const group = opts.group ?? "default";
      const existing = connections.find(
        (c) => !c.destroyed && c.group === group && c.guildId === opts.guildId,
      );
      if (existing) return existing;
      const connection = new FakeConnection(group);
      connection.guildId = opts.guildId;
      connections.push(connection);
      return connection;
    },
    entersState: async () => undefined,
    VoiceConnectionStatus: { Ready: "ready" },
    AudioPlayerStatus: { Idle: "idle" },
    createAudioPlayer: () => new FakePlayer(),
    createAudioResource: (stream) => stream,
    createEncoder: () => ({
      encode: (pcm) => pcm,
      delete: () => undefined,
    }),
  };
}

/** A Kokoro stand-in: answers with PCM whose sample value names the voice. */
async function startTts() {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(pcmFor(body.voice));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function scenario() {
  return parseScenario({
    name: "three-person",
    speakers: [
      { name: "Dana", voice: "af_heart" },
      { name: "Alex", voice: "am_michael" },
      { name: "Sam", voice: "bf_emma" },
    ],
    steps: [
      { speaker: "Dana", mode: "voice", text: "Good morning, everyone." },
      { speaker: "Alex", mode: "voice", text: "Traffic was awful today." },
      { speaker: "Sam", mode: "voice", text: "Betty, what is the weather in Albany?" },
    ],
  });
}

const ENV = {
  DISCORD_TOKEN_DANA: "dana-token",
  DISCORD_TOKEN_ALEX: "alex-token",
  DISCORD_TOKEN_SAM: "sam-token",
};

test("three bots joining one channel each get their own voice connection", async () => {
  const tts = await startTts();
  const runtime = fakeRuntime();
  try {
    await runScenario({
      config: {
        guildId: GUILD,
        voiceChannelId: VOICE_CHANNEL,
        textChannelId: TEXT_CHANNEL,
        fallbackToken: undefined,
        ttsUrl: tts.url,
        ttsToken: "fake-key",
        ttsEnabled: true,
      },
      scenario: scenario(),
      env: ENV,
      log: silent,
      signal: new AbortController().signal,
      runtime,
    });
  } finally {
    await tts.stop();
  }

  // (a) Each speaker's audio went out on a connection whose group is that bot's own user id.
  assert.equal(runtime.connections.length, 3, "one voice connection per simulated participant");
  const groups = runtime.connections.map((c) => c.group);
  assert.equal(new Set(groups).size, 3, "connections must not share a registry group");
  for (const connection of runtime.connections) {
    assert.ok(connection.played.length > 0, `connection ${connection.group} never carried audio`);
  }

  // (b) No stream was dropped: one player per connection, each having played exactly its line.
  const byId = new Map(runtime.clients.map((c) => [c.user.id, c]));
  for (const client of byId.values()) {
    const connection = runtime.connections.find((c) => c.group === client.user.id);
    assert.ok(connection, `no connection for ${client.user.id}`);
    assert.equal(connection.players.length, 1, "a connection may carry only its own player");
    assert.equal(connection.played.length, 1);
    const sample = connection.played[0].readInt16LE(0);
    const voice = Object.keys(VOICE_SAMPLE).find((v) => VOICE_SAMPLE[v] === sample);
    assert.ok(voice, "playback should carry that speaker's synthesized audio");
  }

  // (c) Three distinct users in the room: the run made three clients, not one.
  assert.equal(byId.size, 3);
});

test("a shared token keeps its one connection and one player", async () => {
  // Guards the shared-token mode: one client driving several logical speakers stays one
  // connection, so the per-bot group must not turn that into an extra join.
  const tts = await startTts();
  const runtime = fakeRuntime();
  const sc = parseScenario({
    name: "one-line",
    speakers: [{ name: "Dana", voice: "af_heart" }],
    steps: [{ speaker: "Dana", mode: "voice", text: "Hello there." }],
  });
  try {
    await runScenario({
      config: {
        guildId: GUILD,
        voiceChannelId: VOICE_CHANNEL,
        textChannelId: TEXT_CHANNEL,
        fallbackToken: undefined,
        ttsUrl: tts.url,
        ttsToken: "fake-key",
        ttsEnabled: true,
      },
      scenario: sc,
      env: { DISCORD_TOKEN: "shared" },
      log: silent,
      signal: new AbortController().signal,
      runtime,
    });
  } finally {
    await tts.stop();
  }
  assert.equal(runtime.connections.length, 1);
  assert.equal(runtime.connections[0].players.length, 1);
});
