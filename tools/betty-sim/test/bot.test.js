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
    /** Mirrors @discordjs/voice: speaking events carry the Discord user id. */
    this.receiver = { speaking: new EventEmitter() };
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
    /** Chat lines this client posted, with the Discord id a reply reference would name. */
    this.sent = [];
    this.channels = {
      fetch: async (id) =>
        id === TEXT_CHANNEL
          ? {
              isTextBased: () => true,
              send: async (text) => {
                const message = { id: `msg-${this.sent.length + 1}`, text };
                this.sent.push(message);
                return message;
              },
            }
          : null,
    };
    this.guilds = {
      fetch: async () => ({
        voiceAdapterCreator: { fake: true },
        members: { me: { setNickname: async () => undefined } },
        channels: {
          fetch: async (id) =>
            id === VOICE_CHANNEL
              ? {
                  isVoiceBased: () => true,
                  // Betty is a non-simulated bot already sitting in the voice channel.
                  members: new Map([
                    ["900001", { displayName: "Betty", user: { bot: true, username: "Betty" } }],
                  ]),
                }
              : null,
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

/**
 * Drives a one-line scenario through the fake runtime while a non-sim user posts chat replies on
 * an interval, so whether the reply lands inside the expectation window does not depend on exact
 * startup timing.
 */
async function runWithReplies({ expectation, reply }) {
  const tts = await startTts();
  const runtime = fakeRuntime();
  const sc = parseScenario({
    name: "expectation",
    speakers: [{ name: "Dana", voice: "af_heart" }],
    steps: [{ speaker: "Dana", mode: "voice", text: "Betty, status?", expectation }],
  });
  let timer;
  let stopped = false;
  const run = runScenario({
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
  if (reply) {
    // Recursive setTimeout (not setInterval) so this file needs only the tool's known globals.
    const tick = () => {
      if (stopped) return;
      for (const client of runtime.clients) {
        client.emit("messageCreate", {
          channelId: TEXT_CHANNEL,
          author: { id: "900001", username: "Hive Meeting Attendee" },
          content: "The release candidate is green.",
        });
      }
      timer = setTimeout(tick, 40);
    };
    timer = setTimeout(tick, 40);
  }
  try {
    return await run;
  } finally {
    stopped = true;
    clearTimeout(timer);
    await tts.stop();
  }
}

test("an expectation passes when a reply lands inside the window", async () => {
  const summary = await runWithReplies({
    expectation: { reply: "yes", by_s: 2 },
    reply: true,
  });
  assert.equal(summary.scored, 1);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 0);
  assert.match(summary.lines[0].detail, /reply after/);
});

test("an expectation fails when the window closes with no reply", async () => {
  const summary = await runWithReplies({
    expectation: { reply: "yes", by_s: 0.15 },
    reply: false,
  });
  assert.equal(summary.failed, 1);
  assert.match(summary.lines[0].detail, /no reply within 0.15 s/);
});

test("a no expectation passes on silence and fails on a reply", async () => {
  const quiet = await runWithReplies({ expectation: { reply: "no", by_s: 0.15 }, reply: false });
  assert.equal(quiet.passed, 1);
  assert.match(quiet.lines[0].detail, /silence held/);

  const noisy = await runWithReplies({ expectation: { reply: "no", by_s: 1 }, reply: true });
  assert.equal(noisy.failed, 1);
  assert.match(noisy.lines[0].detail, /unexpected reply from Hive Meeting Attendee/);
});

test("a spoken reply from a non-sim bot passes an expectation", async () => {
  const tts = await startTts();
  const runtime = fakeRuntime();
  const sc = parseScenario({
    name: "voice-reply",
    speakers: [{ name: "Dana", voice: "af_heart" }],
    steps: [
      {
        speaker: "Dana",
        mode: "voice",
        text: "Betty, what's the release status?",
        expectation: { reply: "yes", by_s: 2 },
      },
    ],
  });
  let timer;
  let stopped = false;
  const run = runScenario({
    config: {
      guildId: GUILD,
      voiceChannelId: VOICE_CHANNEL,
      textChannelId: TEXT_CHANNEL,
      fallbackToken: undefined,
      ttsUrl: tts.url,
      ttsToken: "fake-key",
      ttsEnabled: true,
      replyVoice: "bot",
    },
    scenario: sc,
    env: { DISCORD_TOKEN: "shared" },
    log: silent,
    signal: new AbortController().signal,
    runtime,
  });
  // Betty starts talking: the voice runtime reports her user id, and no chat line is posted.
  const tick = () => {
    if (stopped) return;
    for (const connection of runtime.connections) {
      connection.receiver.speaking.emit("start", "900001");
    }
    timer = setTimeout(tick, 40);
  };
  timer = setTimeout(tick, 40);
  let summary;
  try {
    summary = await run;
  } finally {
    stopped = true;
    clearTimeout(timer);
    await tts.stop();
  }
  assert.equal(summary.passed, 1);
  assert.match(summary.lines[0].detail, /reply after/);
});

/**
 * Reproduces hivecommons/hive#21629: two `eventual` steps are posted back to back and one reply
 * comes back referencing the second step's line. The oldest-window queue scored it against the
 * first line, which then passed while the line that had just been answered failed.
 */
test("a reply is scored against the step whose message it references", async (t) => {
  // The reply windows use unref'd timers; keep the test runner's event loop alive while awaiting.
  const hold = setInterval(() => {}, 1000);
  t.after(() => clearInterval(hold));
  const runtime = fakeRuntime();
  const sc = parseScenario({
    name: "shared-queue",
    speakers: [{ name: "Dana", voice: "af_heart" }],
    steps: [
      {
        speaker: "Dana",
        mode: "chat",
        text: "Betty, what's the latest build on main?",
        expectation: { reply: "eventual", by_s: 1.5 },
      },
      {
        speaker: "Dana",
        mode: "chat",
        text: "Betty, can you recap the timeline?",
        expectation: { reply: "eventual", by_s: 1.5 },
      },
    ],
  });
  let timer;
  const answerSecond = () => {
    const posted = runtime.clients.flatMap((client) => client.sent);
    if (posted.length < 2) {
      timer = setTimeout(answerSecond, 10);
      return;
    }
    // Both windows are open; the answer references the second step's chat line.
    for (const client of runtime.clients) {
      client.emit("messageCreate", {
        channelId: TEXT_CHANNEL,
        author: { id: "900001", username: "Hive Meeting Attendee" },
        content: "The timeline was: 502s, rollback, recovery.",
        reference: { messageId: posted[1].id },
      });
    }
  };
  timer = setTimeout(answerSecond, 10);
  let summary;
  try {
    summary = await runScenario({
      config: {
        guildId: GUILD,
        voiceChannelId: VOICE_CHANNEL,
        textChannelId: TEXT_CHANNEL,
        fallbackToken: undefined,
        ttsEnabled: false,
      },
      scenario: sc,
      env: { DISCORD_TOKEN: "shared" },
      log: silent,
      signal: new AbortController().signal,
      runtime,
    });
  } finally {
    clearTimeout(timer);
  }
  assert.equal(summary.scored, 2);
  assert.equal(summary.lines[0].pass, false, "the build-status line was not answered");
  assert.match(summary.lines[0].detail, /no reply within 1.5 s/);
  assert.equal(summary.lines[1].pass, true, "the recap line is the one that was answered");
  assert.match(summary.lines[1].detail, /reply after/);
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
