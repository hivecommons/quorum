import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DiscordAdapter, HIVE_COMMAND, discordCommand } from "../src/discord/adapter.js";
import { discordAdapters } from "../src/discord/index.js";
import { loadConfig } from "../src/config.js";
import type { DenoiseFactory } from "../src/discord/noise.js";
import { silentLogger, createLogger, type Logger } from "../src/log.js";
import { Meeting, Registry } from "../src/meeting.js";
import type { Transcriber } from "../src/transcribe.js";
import {
  FakeChannel,
  FakeGuild,
  FakeStt,
  FakeTts,
  fakeRuntime,
  interaction,
  member,
  message,
  packets,
  pcm24,
  pcm48,
  type FakePlayer,
  type FakeRuntime,
} from "./helpers/fakeDiscord.js";
import { pcmFrames, upsampleToStereo48k } from "../src/audio.js";
import { fadeEdges } from "../src/discord/speech.js";
import { renderListeningTone } from "../src/tone.js";
import {
  openSse,
  startHarness,
  tempDir,
  TOKEN,
  until,
  writeSecret,
  type Harness,
} from "./helpers/harness.js";

const GUILD = "111111";
const CHANNEL = "222222";
const stt = new FakeStt();
const tts = new FakeTts();
let rt: FakeRuntime;
let h: Harness | undefined;
let guild: FakeGuild;
let channel: FakeChannel;

beforeAll(async () => {
  await stt.start();
  await tts.start();
});
afterAll(async () => {
  await stt.stop();
  await tts.stop();
});

async function boot(
  env: Record<string, string> = {},
  log?: Logger,
  denoiser?: DenoiseFactory,
): Promise<void> {
  rt = fakeRuntime(denoiser ? { denoiser } : {});
  guild = new FakeGuild(GUILD);
  channel = new FakeChannel(CHANNEL);
  channel.members.set("500001", member("500001", "Ana"));
  channel.members.set("500009", member("500009", "SomeBot", true));
  guild.channelsById.set(CHANNEL, channel);
  rt.client.guildMap.set(GUILD, guild);
  const dir = tempDir();
  h = await startHarness(
    {
      QUORUM_DISCORD_TOKEN_FILE: writeSecret(dir, "discord", "discord-bot-token"),
      QUORUM_TRANSCRIBE_URL: stt.url,
      QUORUM_TRANSCRIBE_TOKEN_FILE: writeSecret(dir, "stt", "stt-token"),
      QUORUM_TRANSCRIBE_LANGUAGE: "en",
      QUORUM_DISCORD_MIN_SEGMENT_MS: "100",
      QUORUM_DISCORD_MAX_SEGMENT_S: "2",
      ...env,
    },
    discordAdapters(async () => rt),
    log,
  );
  await until(() => guild.commandSets.length > 0);
}

beforeEach(() => {
  stt.bodies = [];
  stt.replies = [];
  tts.requests = [];
  tts.replies = [];
  tts.byInput.clear();
});
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function H(): Harness {
  if (!h) throw new Error("not booted");
  return h;
}

async function joinDiscord(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await H().call("meeting.join", {
    platform: "discord",
    guild_id: GUILD,
    channel_id: CHANNEL,
    ...extra,
  });
  expect(r).toMatchObject({ ok: true, platform: "discord", state: "live" });
  return r.meeting_id as string;
}

describe("Discord voice", () => {
  it("logs in, registers /hive per guild, joins and attributes segments by user", async () => {
    await boot();
    expect(rt.client.loginToken).toBe("discord-bot-token");
    expect(guild.commandSets[0]).toEqual([HIVE_COMMAND]);
    const id = await joinDiscord();
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");

    // The other bot in the channel is a participant too; only quorum's own member is hidden.
    expect((await H().call("meeting.status", { meeting_id: id })).participants).toEqual([
      { id: "500001", name: "Ana" },
      { id: "500009", name: "SomeBot" },
    ]);

    conn.speaking.emit("start", "500001");
    conn.speaking.emit("start", "500001");
    expect(conn.subscribeOpts).toEqual([{ end: { behavior: 1, duration: 500 } }]);
    const stream = conn.streams.get("500001");
    for (let i = 0; i < 25; i++) stream?.emit("data", pcm48(20));
    stream?.emit("end");
    await sse.waitFor((e) => e.some((x) => x.type === "segment"));
    const seg = sse.events.find((e) => e.type === "segment");
    expect(seg).toMatchObject({
      meeting_id: id,
      seq: 1,
      speaker: { id: "500001", name: "Ana" },
      text: "hello from discord",
      final: true,
    });
    expect(seg?.start).toBeGreaterThanOrEqual(0);
    expect((seg?.end as number) - (seg?.start as number)).toBeCloseTo(0.5, 2);
    const req = stt.bodies[0];
    expect(req?.headers["x-api-key"]).toBe("stt-token");
    const text = req?.body.toString("latin1") ?? "";
    expect(text).toContain("RIFF");
    expect(text).toContain('name="model"');
    expect(text).toContain('name="language"');
    expect((await H().call("transcript.read", { meeting_id: id })).segments).toHaveLength(1);
    sse.close();
  });

  it("attributes three speakers on one connection to their own ids and drops none", async () => {
    await boot();
    const id = await joinDiscord();
    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");
    const speakers = ["500010", "500011", "500012"];
    // Three simulated bots start talking in the same tick, as they do when three connections
    // join seconds apart. Each must keep its own id, name and audio.
    for (const userId of speakers) {
      channel.members.set(userId, member(userId, `Sim ${userId.slice(-1)}`, true));
      conn.speaking.emit("start", userId);
      const stream = conn.streams.get(userId);
      for (let i = 0; i < 25; i++) stream?.emit("data", pcm48(20));
      stream?.emit("end");
    }
    await until(() => stt.bodies.length === 3);
    await new Promise((r) => setTimeout(r, 50));
    const segs = (await H().call("transcript.read", { meeting_id: id })).segments as {
      speaker: { id: string; name: string };
    }[];
    expect(segs.map((s) => s.speaker.id)).toEqual(speakers);
    expect(segs.map((s) => s.speaker.name)).toEqual(["Sim 0", "Sim 1", "Sim 2"]);

    // Roster: all three simulated bots are participants, not just the first.
    const status = await H().call("meeting.status", { meeting_id: id });
    const ids = (status.participants as { id: string }[]).map((p) => p.id);
    for (const userId of speakers) expect(ids).toContain(userId);
  });

  const OTHER = "444444";
  const joinOther = () =>
    H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: OTHER });
  const addOtherChannel = () => guild.channelsById.set(OTHER, new FakeChannel(OTHER));
  const busy = (id: string) => ({
    ok: false,
    error: { code: "blocked", message: expect.stringContaining(id) },
  });

  it("refuses a second channel of a guild until the first meeting is over", async () => {
    await boot();
    addOtherChannel();
    const first = await joinDiscord();
    expect(await joinOther()).toMatchObject(busy(first));
    // The first meeting keeps its connection and the bot is not moved.
    expect(rt.connections).toHaveLength(1);
    expect(rt.connections[0]?.destroyed).toBe(false);
    expect((await H().call("meeting.status", { meeting_id: first })).state).toBe("live");
    expect(H().q.quorum.registry.all()).toHaveLength(1);

    await H().call("meeting.leave", { meeting_id: first });
    expect(await joinOther()).toMatchObject({ ok: true, state: "live" });
    // Every connection gets its own @discordjs/voice group.
    expect(rt.connections[1]?.joinOpts?.group).not.toBe(rt.connections[0]?.joinOpts?.group);
  });

  it("lets only one of two concurrent joins take a guild, and frees it when a join fails", async () => {
    await boot();
    addOtherChannel();
    const results = await Promise.all([
      H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
      joinOther(),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ error: { code: "blocked" } });
    expect(rt.connections).toHaveLength(1);

    await H().call("meeting.leave", { meeting_id: results.find((r) => r.ok)?.meeting_id });
    rt.readyError = true;
    expect(await joinOther()).toMatchObject({ error: { code: "upstream_error" } });
    rt.readyError = false;
    await joinDiscord();
  });

  it.each(["looking up the channel", "connecting"])(
    "holds the guild until a join left while %s has wound down",
    async (stage) => {
      await boot();
      addOtherChannel();
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let waiting = false;
      const hold = async (): Promise<void> => {
        waiting = true;
        await gate;
      };
      if (stage === "connecting") {
        const enter = rt.voice.entersState;
        rt.voice.entersState = async (...args) => {
          await hold();
          return enter(...args);
        };
      } else {
        const fetch = guild.channels.fetch;
        guild.channels.fetch = async (cid: string) => {
          if (cid === CHANNEL) await hold();
          return fetch(cid);
        };
      }
      const pending = H().call("meeting.join", {
        platform: "discord",
        guild_id: GUILD,
        channel_id: CHANNEL,
      });
      await until(() => waiting);
      const first = H().q.quorum.registry.all()[0]?.id as string;
      expect(await joinOther()).toMatchObject(busy(first));
      await H().call("meeting.leave", { meeting_id: first });
      expect(await joinOther()).toMatchObject(busy(first));
      // Its own channel too: the old attempt's teardown would disconnect the new connection.
      expect(
        await H().call("meeting.join", {
          platform: "discord",
          guild_id: GUILD,
          channel_id: CHANNEL,
        }),
      ).toMatchObject(busy(first));
      release();
      expect(await pending).toMatchObject({ ok: true, state: "ended" });
      expect(rt.connections.every((c) => c.destroyed)).toBe(true);
      expect(await joinOther()).toMatchObject({ ok: true, state: "live" });
    },
  );

  it("returns the same meeting for a repeat join while the first is still looking up", async () => {
    await boot();
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetch = guild.channels.fetch;
    guild.channels.fetch = async (cid: string) => {
      await gate;
      return fetch(cid);
    };
    const args = { platform: "discord", guild_id: GUILD, channel_id: CHANNEL };
    const pending = H().call("meeting.join", args);
    await until(() => H().q.quorum.registry.all().length === 1);
    const repeat = await H().call("meeting.join", args);
    expect(repeat).toMatchObject({ ok: true, state: "joining" });
    release();
    expect(await pending).toMatchObject({ meeting_id: repeat.meeting_id, state: "live" });
    expect(rt.connections).toHaveLength(1);
  });

  it("holds the guild through a watchdog rejoin, even one the meeting is left during", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" });
    addOtherChannel();
    const first = await joinDiscord();
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let waiting = false;
    const enter = rt.voice.entersState;
    rt.voice.entersState = async (...args) => {
      waiting = true;
      await gate;
      return enter(...args);
    };
    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");
    conn.state.status = "signalling";
    await until(() => waiting, 5000);
    expect(await joinOther()).toMatchObject(busy(first));
    expect(await H().call("meeting.leave", { meeting_id: first })).toEqual({
      ok: true,
      state: "ended",
    });
    expect(await joinOther()).toMatchObject(busy(first));
    release();
    await until(() => rt.connections[1]?.destroyed === true);
    rt.voice.entersState = enter;
    expect(await joinOther()).toMatchObject({ ok: true, state: "live" });
  });

  it("lets a separate bot client join another channel of the same guild", async () => {
    await boot();
    addOtherChannel();
    await joinDiscord();
    const rt2 = fakeRuntime();
    rt2.client.guildMap.set(GUILD, guild);
    // @discordjs/voice's connection registry is shared by every client in the process.
    rt2.voice = rt.voice;
    const registry = new Registry(1000);
    const adapter = new DiscordAdapter({
      runtime: rt2,
      registry,
      log: silentLogger,
      config: loadConfig({}),
      transcriber: { transcribe: async () => "x" } as unknown as Transcriber,
    });
    await adapter.start("t2");
    const meeting = new Meeting({ platform: "discord", bufferSize: 10 });
    meeting.guildId = GUILD;
    meeting.channelId = OTHER;
    registry.add(meeting);
    await adapter.join(meeting, { displayName: "Hive notes", voice: false });
    expect(meeting.state).toBe("live");
    expect(rt.connections).toHaveLength(2);
    expect(rt.connections[0]?.destroyed).toBe(false);
    await adapter.close();
  });

  it("cuts long speech at QUORUM_DISCORD_MAX_SEGMENT_S, drops short blips, bad packets and failed transcriptions", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, fields }),
    };
    await boot({ QUORUM_TRANSCRIBE_MAX_ATTEMPTS: "1" }, log);
    const id = await joinDiscord();
    const conn = rt.connections[0];
    conn?.speaking.emit("start", "500002");
    const s = conn?.streams.get("500002");
    for (let i = 0; i < 110; i++) s?.emit("data", pcm48(20));
    await until(() => stt.bodies.length === 1);
    stt.replies.push({ status: 500, body: "boom" });
    s?.emit("end");
    await new Promise((r) => setTimeout(r, 100));
    const segs = (await H().call("transcript.read", { meeting_id: id })).segments as {
      speaker: { name: string };
    }[];
    expect(segs).toHaveLength(1);
    expect(segs[0]?.speaker.name).toBe("user 500002");

    conn?.speaking.emit("start", "500003");
    rt.decodeError = true;
    conn?.streams.get("500003")?.emit("data", Buffer.alloc(10));
    rt.decodeError = false;
    conn?.streams.get("500003")?.emit("data", pcm48(20));
    conn?.streams.get("500003")?.emit("error", new Error("stream broke"));
    conn?.speaking.emit("start", "500004");
    stt.replies.push({ status: 200, body: { text: "   " } });
    for (let i = 0; i < 10; i++) conn?.streams.get("500004")?.emit("data", pcm48(20));
    conn?.streams.get("500004")?.emit("end");
    await until(() => stt.bodies.length === 3);
    await new Promise((r) => setTimeout(r, 50));
    expect((await H().call("transcript.read", { meeting_id: id })).segments).toHaveLength(1);
    // The failed segment is counted as lost speech; the blank answer is not a drop.
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_transcript_segments_dropped_total{adapter="discord"} 1');
    // The undecodable packet is counted too: speech lost before transcription was attempted.
    expect(metrics).toContain("quorum_audio_packets_dropped_total 1");
    // The drop is attributed to the meeting it happened in.
    expect(
      warns.find((w) => w.msg === "discord: transcription failed; segment dropped")?.fields,
    ).toMatchObject({ meeting_id: id });
  });

  it("prompts Whisper with the bot's name and retries a busy service before keeping the segment", async () => {
    await boot({
      QUORUM_TRANSCRIBE_BACKOFF_BASE_MS: "1",
      QUORUM_TRANSCRIBE_BACKOFF_MAX_MS: "5",
      QUORUM_TRANSCRIBE_HOTWORDS: "Hive",
    });
    const id = await joinDiscord({ display_name: "Betty Bee from the hive" });
    stt.replies.push({ status: 503, body: "busy" }, { status: 502, body: "bad gateway" });
    const conn = rt.connections[0];
    conn?.speaking.emit("start", "500001");
    const s = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20));
    s?.emit("end");
    await until(() => stt.bodies.length === 3);
    await new Promise((r) => setTimeout(r, 50));
    const segs = (await H().call("transcript.read", { meeting_id: id })).segments as {
      text: string;
    }[];
    expect(segs.map((x) => x.text)).toEqual(["hello from discord"]);
    for (const b of stt.bodies) {
      const form = b.body.toString("latin1");
      expect(form).toContain('name="prompt"');
      expect(form).toContain("Betty, Betty Bee from the hive, Hive.");
    }
  });

  it("drops a segment only after the bounded attempts and keeps each speaker's order", async () => {
    await boot({
      QUORUM_TRANSCRIBE_MAX_ATTEMPTS: "2",
      QUORUM_TRANSCRIBE_BACKOFF_BASE_MS: "20",
      QUORUM_TRANSCRIBE_BACKOFF_MAX_MS: "40",
    });
    const id = await joinDiscord({ display_name: "Betty" });
    const conn = rt.connections[0];
    // First segment: one 503, then answered "one" on the retry. Second: answered "two" at once,
    // but it is only sent after the first settled, so the transcript reads in spoken order.
    stt.replies.push({ status: 503, body: "busy" }, { status: 200, body: { text: "one" } });
    stt.replies.push({ status: 200, body: { text: "two" } });
    conn?.speaking.emit("start", "500001");
    let s = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20));
    s?.emit("end");
    // A segment's key is its start in whole milliseconds: let the clock move on, as speech does.
    await new Promise((r) => setTimeout(r, 5));
    conn?.speaking.emit("start", "500001");
    s = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20));
    s?.emit("end");
    await until(() => stt.bodies.length === 3);
    await new Promise((r) => setTimeout(r, 50));
    let segs = (await H().call("transcript.read", { meeting_id: id })).segments as {
      text: string;
    }[];
    expect(segs.map((x) => x.text)).toEqual(["one", "two"]);

    stt.replies.push({ status: 503, body: "busy" }, { status: 503, body: "still busy" });
    conn?.speaking.emit("start", "500001");
    s = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20));
    s?.emit("end");
    await until(() => stt.bodies.length === 5);
    await new Promise((r) => setTimeout(r, 50));
    segs = (await H().call("transcript.read", { meeting_id: id })).segments as { text: string }[];
    expect(segs.map((x) => x.text)).toEqual(["one", "two"]);
  });

  it("never sends all-quiet audio, and merges a speaker's backlog into one request while STT is busy", async () => {
    await boot({
      QUORUM_TRANSCRIBE_MAX_ATTEMPTS: "2",
      QUORUM_TRANSCRIBE_BACKOFF_BASE_MS: "200",
      QUORUM_TRANSCRIBE_BACKOFF_MAX_MS: "200",
    });
    const id = await joinDiscord({ display_name: "Betty" });
    const conn = rt.connections[0];
    const speak = (value: number) => {
      conn?.speaking.emit("start", "500001");
      const s = conn?.streams.get("500001");
      for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20, value));
      s?.emit("end");
    };
    speak(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(stt.bodies).toHaveLength(0);

    // The first segment meets a busy service and waits out its backoff; two more arrive meanwhile.
    stt.replies.push(
      { status: 503, body: "busy" },
      { status: 200, body: { text: "first" } },
      { status: 200, body: { text: "second and third" } },
    );
    speak(1000);
    await until(() => stt.bodies.length === 1);
    speak(1000);
    speak(1000);
    await until(() => stt.bodies.length === 3);
    await new Promise((r) => setTimeout(r, 50));
    const segs = (await H().call("transcript.read", { meeting_id: id })).segments as {
      text: string;
      start: number;
      end: number;
    }[];
    expect(segs.map((x) => x.text)).toEqual(["first", "second and third"]);
    // The merged request carried both waiting segments: twice one segment's audio.
    const [, , merged] = stt.bodies;
    expect((merged?.body.length ?? 0) / (stt.bodies[0]?.body.length ?? 1)).toBeGreaterThan(1.8);
    expect(stt.bodies).toHaveLength(3);
  });

  it("gates room noise so a noise-only utterance never reaches the transcription service", async () => {
    await boot();
    const id = await joinDiscord();
    const conn = rt.connections[0];
    conn?.speaking.emit("start", "500001");
    const s = conn?.streams.get("500001");
    // 25 frames of steady room noise, well below the default 500 RMS gate, never becomes speech.
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20, 200));
    s?.emit("end");
    await new Promise((r) => setTimeout(r, 100));
    expect(stt.bodies).toHaveLength(0);
    expect((await H().call("transcript.read", { meeting_id: id })).segments).toHaveLength(0);

    // The same speaker talking over the noise still reaches STT.
    stt.replies.push({ status: 200, body: { text: "over the television" } });
    conn?.speaking.emit("start", "500001");
    const s2 = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s2?.emit("data", pcm48(20, 1200));
    s2?.emit("end");
    await until(() => stt.bodies.length === 1);
    const segs = (await H().call("transcript.read", { meeting_id: id })).segments as {
      text: string;
    }[];
    expect(segs.map((x) => x.text)).toEqual(["over the television"]);
  });

  /**
   * A deterministic stand-in for RNNoise on the fake's constant PCM: a level below 1500 is the
   * room's noise bed and is removed (VAD 0); anything louder is the talker and passes (VAD 0.9).
   */
  const roomDenoiser: DenoiseFactory = {
    frameSize: 480,
    create: () => ({
      processFrame: (f: Float32Array) => {
        let peak = 0;
        for (const v of f) peak = Math.max(peak, Math.abs(v));
        if (peak < 1500) {
          f.fill(0);
          return 0;
        }
        return 0.9;
      },
    }),
  };

  it("denoises by default, so a noise bed above the gate threshold never reaches STT", async () => {
    const lines: string[] = [];
    // Periodic counter lines off, so the one final line covers the whole noise-only stream.
    await boot(
      { QUORUM_NOISE_STATS_INTERVAL_S: "0" },
      createLogger("debug", (l) => lines.push(l)),
      roomDenoiser,
    );
    const id = await joinDiscord();
    const conn = rt.connections[0];
    conn?.speaking.emit("start", "500001");
    const s = conn?.streams.get("500001");
    // 800 RMS is above the 500 gate threshold: the gate alone would upload this as speech.
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20, 800));
    s?.emit("end");
    await new Promise((r) => setTimeout(r, 100));
    expect(stt.bodies).toHaveLength(0);
    expect((await H().call("transcript.read", { meeting_id: id })).segments).toHaveLength(0);
    // The speaker's counters still report what was dropped.
    const final = lines
      .filter((l) => l.includes("noise gate counters (final)"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(final).toEqual([
      expect.objectContaining({
        speaker: "500001",
        frames_received: 25,
        frames_passed: 0,
        frames_dropped: 25,
        dropped_ms: 500,
      }),
    ]);

    // Speech over the same bed still reaches STT.
    stt.replies.push({ status: 200, body: { text: "over the fan" } });
    conn?.speaking.emit("start", "500001");
    const s2 = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s2?.emit("data", pcm48(20, i < 5 ? 800 : 2400));
    s2?.emit("end");
    await until(() => stt.bodies.length === 1);
    const segs = (await H().call("transcript.read", { meeting_id: id })).segments as {
      text: string;
    }[];
    expect(segs.map((x) => x.text)).toEqual(["over the fan"]);
  });

  it("keeps the gate as the cheap mode, which lets a loud noise bed through", async () => {
    await boot({ QUORUM_NOISE_SUPPRESSION: "gate" }, undefined, roomDenoiser);
    await joinDiscord();
    const conn = rt.connections[0];
    conn?.speaking.emit("start", "500001");
    const s = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20, 800));
    s?.emit("end");
    await until(() => stt.bodies.length === 1);
  });

  it("counts undecodable packets and warns once per window while they persist", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, fields }),
    };
    await boot({}, log);
    await joinDiscord();
    const conn = rt.connections[0];
    conn?.speaking.emit("start", "500002");
    const s = conn?.streams.get("500002");
    rt.decodeError = true;
    // Past the warn threshold inside one window: one warn line, not one per dropped packet.
    for (let i = 0; i < 12; i++) s?.emit("data", pcm48(20));
    rt.decodeError = false;
    s?.emit("end");
    await new Promise((r) => setTimeout(r, 50));
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain("quorum_audio_packets_dropped_total 12");
    const dropWarns = warns.filter(
      (w) => w.msg === "discord: dropping undecodable packets; speech is being lost",
    );
    expect(dropWarns).toHaveLength(1);
    expect(dropWarns[0]?.fields).toMatchObject({ speaker: "500002", dropped: 10 });
  });

  it("counts a stream whose RNNoise fails at runtime as a denoiser fallback", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, fields }),
    };
    // An engine that traps on the first frame: the stream must carry on on the gate alone.
    const failing: DenoiseFactory = {
      frameSize: 480,
      create: () => ({
        processFrame: () => {
          throw new Error("wasm trap");
        },
      }),
    };
    await boot({}, log, failing);
    await joinDiscord();
    const conn = rt.connections[0];
    conn?.speaking.emit("start", "500001");
    const s = conn?.streams.get("500001");
    for (let i = 0; i < 10; i++) s?.emit("data", pcm48(20, 1200));
    s?.emit("end");
    await new Promise((r) => setTimeout(r, 50));
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain("quorum_audio_denoiser_fallback_total 1");
    expect(
      warns.filter(
        (w) => w.msg === "discord: RNNoise failed; this stream falls back to the energy gate",
      ),
    ).toHaveLength(1);
  });

  it("tracks people joining and leaving the channel", async () => {
    await boot();
    const id = await joinDiscord();
    rt.client.emit(
      "voiceStateUpdate",
      { id: "500005", channelId: null },
      { id: "500005", channelId: CHANNEL, member: member("500005", "Bo") },
    );
    rt.client.emit(
      "voiceStateUpdate",
      { id: "500009", channelId: null },
      { id: "500009", channelId: CHANNEL, member: member("500009", "Bot", true) },
    );
    rt.client.emit(
      "voiceStateUpdate",
      { id: "500006", channelId: null },
      { id: "500006", channelId: "333333" },
    );
    let st = await H().call("meeting.status", { meeting_id: id });
    expect((st.participants as { name: string }[]).map((p) => p.name)).toEqual([
      "Ana",
      "SomeBot",
      "Bo",
    ]);
    rt.client.emit(
      "voiceStateUpdate",
      { id: "500005", channelId: CHANNEL },
      { id: "500005", channelId: null, member: null },
    );
    // The bot also leaves the channel's member list; a refresh must not re-add it.
    channel.members.delete("500009");
    rt.client.emit(
      "voiceStateUpdate",
      { id: "500009", channelId: CHANNEL },
      { id: "500009", channelId: null, member: null },
    );
    st = await H().call("meeting.status", { meeting_id: id });
    expect((st.participants as { name: string }[]).map((p) => p.name)).toEqual(["Ana"]);
  });

  it("posts chat to the voice channel's text chat and refuses say", async () => {
    await boot();
    const id = await joinDiscord();
    expect(await H().call("chat.post", { meeting_id: id, text: "notes are on" })).toMatchObject({
      ok: true,
      delivery: "confirmed",
      message_id: "msg-1",
    });
    expect(channel.sent).toEqual(["notes are on"]);
    channel.sendError = new Error("Missing Permissions");
    expect(await H().call("chat.post", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "upstream_error", message: expect.stringContaining("Missing Permissions") },
    });
    expect(await H().call("say", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "platform_unavailable" },
    });
  });

  it("edits a posted line by its message id", async () => {
    await boot();
    const id = await joinDiscord();
    const posted = await H().call("chat.post", { meeting_id: id, text: "Looking." });
    const messageId = posted.message_id as string;
    expect(messageId).toBe("msg-1");
    expect(
      await H().call("chat.edit", { meeting_id: id, message_id: messageId, text: "Looking.." }),
    ).toEqual({
      ok: true,
      edited: true,
    });
    expect(channel.messagesById.get(messageId)).toBe("Looking..");
    channel.editError = new Error("Missing Permissions");
    expect(
      await H().call("chat.edit", { meeting_id: id, message_id: messageId, text: "Looking..." }),
    ).toMatchObject({
      error: { code: "upstream_error", message: expect.stringContaining("Missing Permissions") },
    });
    expect(await H().call("chat.edit", { meeting_id: id, message_id: messageId })).toMatchObject({
      error: { code: "invalid_argument" },
    });
    expect(
      await H().call("chat.edit", { meeting_id: "m_nope", message_id: messageId, text: "x" }),
    ).toMatchObject({ error: { code: "not_found" } });
  });

  it("is idempotent, leaves, and deletes", async () => {
    await boot();
    const id = await joinDiscord();
    expect(
      (
        await H().call("meeting.join", {
          platform: "discord",
          guild_id: GUILD,
          channel_id: CHANNEL,
        })
      ).meeting_id,
    ).toBe(id);
    expect(await H().call("meeting.leave", { meeting_id: id })).toEqual({
      ok: true,
      state: "ended",
    });
    expect(rt.connections[0]?.destroyed).toBe(true);
    expect(await H().call("chat.post", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "not_live" },
    });
    const id2 = await joinDiscord();
    expect(id2).not.toBe(id);
    expect(await H().call("meeting.delete", { meeting_id: id2 })).toEqual({
      ok: true,
      deleted: true,
    });
    expect(rt.connections[1]?.destroyed).toBe(true);
    expect(await H().call("meeting.delete", { meeting_id: id })).toEqual({
      ok: true,
      deleted: true,
    });
  });

  it("ends the meeting when the voice connection is destroyed or does not recover", async () => {
    await boot();
    let id = await joinDiscord();
    rt.connections[0]?.emit("stateChange", { status: "ready" }, { status: "destroyed" });
    await until(() => H().q.quorum.registry.get(id)?.state === "ended");
    expect(H().q.quorum.registry.get(id)?.reason).toBe("disconnected");

    id = await joinDiscord();
    rt.recover = true;
    rt.connections[1]?.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    rt.connections[1]?.emit("stateChange", { status: "ready" }, { status: "signalling" });
    await new Promise((r) => setTimeout(r, 20));
    expect(H().q.quorum.registry.get(id)?.state).toBe("live");
    rt.recover = false;
    rt.connections[1]?.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    await until(() => H().q.quorum.registry.get(id)?.state === "ended");
    expect(rt.connections[1]?.destroyed).toBe(true);
  });

  it("ignores a failed reconnect wait of a meeting that was left during it", async () => {
    await boot();
    const id = await joinDiscord();
    let reject = (): void => undefined;
    const gate = new Promise<never>((_resolve, rej) => {
      reject = () => rej(new Error("timeout"));
    });
    rt.voice.entersState = () => gate;
    const escaped: unknown[] = [];
    const onRejection = (err: unknown): void => void escaped.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      rt.connections[0]?.emit("stateChange", { status: "ready" }, { status: "disconnected" });
      expect(await H().call("meeting.leave", { meeting_id: id })).toEqual({
        ok: true,
        state: "ended",
      });
      reject();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(escaped).toEqual([]);
    expect(H().q.quorum.registry.get(id)).toMatchObject({ state: "ended", reason: "left" });
  });

  it.each([
    ["unknown guild", () => rt.client.guildMap.clear(), "not_found"],
    ["missing channel", () => guild.channelsById.clear(), "invalid_argument"],
    ["text channel", () => (channel.voice = false), "invalid_argument"],
    ["no permission", () => (channel.joinable = false), "blocked"],
    ["voice timeout", () => (rt.readyError = true), "upstream_error"],
  ])("maps join failure: %s", async (_name, arrange, code) => {
    await boot();
    const sse = await openSse(`${H().q.url}/events`);
    arrange();
    const result = await H().call("meeting.join", {
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
    });
    expect(result).toMatchObject({ ok: false, error: { code, message: expect.any(String) } });
    const error = result.error as { message: string };
    await sse.waitFor((events) => events.some((event) => event.state === "failed"));
    expect(sse.events.find((event) => event.state === "failed")).toMatchObject({
      type: "state",
      reason: code,
      message: error.message,
    });
    sse.close();
    expect(H().q.quorum.registry.all()).toEqual([]);
  });

  it("names the missing voice permissions when the bot cannot join", async () => {
    await boot();
    channel.joinable = false;
    channel.granted = 1n << 10n; // View Channel only
    expect(
      await H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
    ).toMatchObject({
      ok: false,
      error: { code: "blocked", message: expect.stringContaining("missing Connect") },
    });
  });

  it("asks for Speak too when the bot speaks", async () => {
    await boot(ttsEnv());
    channel.joinable = false;
    channel.granted = 0n;
    const res = await H().call("meeting.join", {
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
    });
    expect(res).toMatchObject({
      error: {
        code: "blocked",
        message: expect.stringContaining("missing View Channel, Connect, Speak"),
      },
    });
  });

  it("names no permission when discord.js says unjoinable to an administrator", async () => {
    await boot();
    channel.joinable = false;
    channel.granted = 1n << 3n; // Administrator
    const res = await H().call("meeting.join", {
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
    });
    expect(res).toMatchObject({ error: { code: "blocked" } });
    expect((res.error as { message: string }).message).not.toContain("missing");
  });

  it("fetches the bot's own member before judging the channel unjoinable", async () => {
    await boot();
    guild.members.me = null;
    channel.joinable = false;
    guild.onFetchMe = () => (channel.joinable = true);
    await joinDiscord();
    expect(guild.fetchMeCalls).toBe(1);
  });

  it("still answers blocked when the bot's member cannot be fetched", async () => {
    await boot();
    guild.members.me = null;
    guild.fetchMeError = new Error("Unknown Member");
    channel.joinable = false;
    expect(
      await H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
    ).toMatchObject({ ok: false, error: { code: "blocked" } });
  });

  it("needs a transcription service", async () => {
    await boot({ QUORUM_TRANSCRIBE_URL: "" });
    expect(
      await H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
    ).toMatchObject({
      error: {
        code: "platform_unavailable",
        message: expect.stringContaining("QUORUM_TRANSCRIBE_URL"),
      },
    });
  });
});

function ttsEnv(): Record<string, string> {
  return {
    QUORUM_TTS_URL: tts.url,
    QUORUM_TTS_TOKEN_FILE: writeSecret(tempDir(), "tts", "kokoro-key"),
  };
}

const S1 = "This is the first sentence of the line.";
const S2 = "And this is the second sentence of it.";
const S3 = "Here is a third one to end the line.";
const CLIP_SAMPLES = 600;
/** 600 samples at 24 kHz mono. */
const CLIP_MS = 25;

/** A TTS answer whose every sample is `value`, long enough that its middle is not faded. */
function clip(value: number): Buffer {
  return pcm24(Array.from({ length: CLIP_SAMPLES }, () => value));
}

/** The sample value in the middle of the i-th clip handed to the player. */
async function playedValue(i: number): Promise<number> {
  const pcm = Buffer.concat(await packets(player().played[i] as never));
  // Sample n of the 24 kHz clip is frame 2n of the 48 kHz stereo playback, 4 bytes a frame.
  return pcm.readInt16LE((CLIP_SAMPLES / 2) * 2 * 4);
}

function player(i = 0): FakePlayer {
  const p = rt.players[i];
  if (!p) throw new Error("no player");
  return p;
}

describe("Discord speech", () => {
  it("joins unmuted, synthesizes with Kokoro and plays 48 kHz stereo Opus frames", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    const conn = rt.connections[0];
    expect(conn?.joinOpts?.selfMute).toBe(false);
    expect(conn?.players).toEqual([player()]);
    const pcm = pcm24(Array.from({ length: 600 }, (_, i) => i));
    tts.replies.push({ status: 200, body: pcm });
    // 600 samples at 24 kHz mono = 25 ms of audio.
    expect(await H().call("say", { meeting_id: id, text: "Hello, I am Betty." })).toEqual({
      ok: true,
      queued: true,
      duration_ms: 25,
      first_audio_ms: expect.any(Number),
      synth_ms: expect.any(Number),
      cached: false,
    });
    expect(tts.requests[0]).toMatchObject({
      url: "/v1/audio/speech",
      headers: { "x-api-key": "kokoro-key" },
      body: { input: "Hello, I am Betty.", voice: "af_heart", response_format: "pcm" },
    });
    await until(() => player().played.length === 1);
    const got = await packets(player().played[0] as never);
    // Each clip is faded in and out before it is played.
    const want = pcmFrames(upsampleToStereo48k(fadeEdges(Buffer.from(pcm))));
    expect(got.length).toBe(want.length);
    expect(Buffer.concat(got).equals(Buffer.concat(want))).toBe(true);
    expect(rt.encodersFreed).toBe(1);
    player().finish();
  });

  it("barge-in stops the line and drops the clips not yet played when a user starts talking", async () => {
    await boot({ ...ttsEnv(), QUORUM_BARGE_IN: "true" });
    const id = await joinDiscord();
    tts.byInput.set("first", { status: 200, body: clip(1) });
    tts.byInput.set("second", { status: 200, body: clip(2) });
    expect(await H().call("say", { meeting_id: id, text: "first" })).toMatchObject({ ok: true });
    expect(await H().call("say", { meeting_id: id, text: "second" })).toMatchObject({ ok: true });
    await until(() => player().played.length === 1);
    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");
    conn.speaking.emit("start", "500001");
    expect(player().stops).toBeGreaterThanOrEqual(1);
    player().finish();
    await new Promise((res) => setTimeout(res, 50));
    // The second clip was dropped with the interruption, not played over the speaker.
    expect(player().played).toHaveLength(1);
  });

  it("does not barge in when QUORUM_BARGE_IN is unset", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set("first", { status: 200, body: clip(1) });
    tts.byInput.set("second", { status: 200, body: clip(2) });
    expect(await H().call("say", { meeting_id: id, text: "first" })).toMatchObject({ ok: true });
    expect(await H().call("say", { meeting_id: id, text: "second" })).toMatchObject({ ok: true });
    await until(() => player().played.length === 1);
    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");
    conn.speaking.emit("start", "500001");
    expect(player().stops).toBe(0);
    player().finish();
    await until(() => player().played.length === 2);
  });

  it("plays clips in say order even when a later one synthesizes first, and skips failures", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord({ voice_id: "bf_emma" });
    tts.byInput.set("first", { status: 200, body: clip(1), delayMs: 150 });
    tts.byInput.set("second", { status: 200, body: clip(2) });
    tts.byInput.set("broken", { status: 503, body: "kokoro is down" });
    tts.byInput.set("third", { status: 200, body: clip(3) });
    const first = H().call("say", { meeting_id: id, text: "first" });
    await until(() => tts.requests.length === 1);
    const second = H().call("say", { meeting_id: id, text: "second" });
    expect(await second).toMatchObject({ ok: true });
    expect(player().played).toHaveLength(0);
    expect(await first).toMatchObject({ ok: true });
    expect(await H().call("say", { meeting_id: id, text: "broken" })).toMatchObject({
      ok: false,
      error: { code: "upstream_error", message: expect.stringContaining("503") },
    });
    expect(await H().call("say", { meeting_id: id, text: "third" })).toMatchObject({ ok: true });
    expect(tts.requests.map((r) => r.body.voice)).toEqual([
      "bf_emma",
      "bf_emma",
      "bf_emma",
      "bf_emma",
    ]);

    await until(() => player().played.length === 1);
    expect(await playedValue(0)).toBe(1);
    player().finish();
    await until(() => player().played.length === 2);
    expect(await playedValue(1)).toBe(2);
    player().finish();
    await until(() => player().played.length === 3);
    expect(await playedValue(2)).toBe(3);
    player().finish();
  });

  it("returns a confirm:false say as soon as its sentences are queued", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 200, body: clip(1), delayMs: 150 });
    const said = await H().call("say", { meeting_id: id, text: S1, confirm: false });
    expect(said).toEqual({ ok: true, queued: true });
    await until(() => tts.requests.length === 1);
    expect(tts.requests.map((r) => r.body.input)).toEqual([S1]);
    expect(player().played).toHaveLength(0);
    await until(() => player().played.length === 1);
    expect(await playedValue(0)).toBe(1);
    player().finish();
  });

  it("counts a streaming say whose first sentence fails as a delivery failure", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 503, body: "kokoro is down" });
    // Streaming: the caller is told ok before the first sentence is even synthesized, so the
    // failure never reaches it — the counter is the only trace of the line that was not spoken.
    expect(await H().call("say", { meeting_id: id, text: S1, confirm: false })).toEqual({
      ok: true,
      queued: true,
    });
    await until(() => tts.requests.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_say_delivery_failures_total{reason="synthesize_skip"} 1');
    expect(metrics).toContain('quorum_tool_calls_total{tool="say",outcome="ok"} 1');
  });

  it("counts playback failures that cut a line short after say answered ok", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 200, body: clip(1) });
    // The player refusing the resource drops the line after the say call already answered ok.
    player().playError = new Error("the player refused the resource");
    expect(await H().call("say", { meeting_id: id, text: S1 })).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 50));
    // An error the player emits on its own drops the rest of the line the same way.
    player().emit("error", new Error("the opus stream broke"));
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_say_delivery_failures_total{reason="playback_error"} 2');
    expect(metrics).toContain('quorum_tool_calls_total{tool="say",outcome="ok"} 1');
  });

  it("barge-in stops the line playing, drops queued lines unsynthesized, and speaks again after", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 200, body: clip(1) });
    tts.byInput.set(S2, { status: 200, body: clip(2), delayMs: 150 });
    tts.byInput.set(S3, { status: 200, body: clip(3) });
    tts.byInput.set("After the barge-in.", { status: 200, body: clip(4) });
    expect(await H().call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 0 });
    expect(await H().call("say", { meeting_id: id, text: S1 })).toMatchObject({ ok: true });
    await until(() => player().played.length === 1);
    // A second line waits behind the first, its first sentence still being synthesized.
    const queued = H().call("say", { meeting_id: id, text: `${S2}  ${S3}` });
    await until(() => tts.requests.length === 2);
    expect(await H().call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 2 });
    expect(player().stops).toBe(1);
    expect(await queued).toMatchObject({ ok: true, queued: true, cancelled: true });
    await new Promise((r) => setTimeout(r, 50));
    // The rest of the cancelled line is never asked for and nothing more is played.
    expect(tts.requests.map((r) => r.body.input)).toEqual([S1, S2]);
    expect(player().played).toHaveLength(1);
    expect(await H().call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 0 });
    // Normal playback resumes: the next line plays and is not marked cancelled.
    const after = await H().call("say", { meeting_id: id, text: "After the barge-in." });
    expect(after).toMatchObject({ ok: true });
    expect(after).not.toHaveProperty("cancelled");
    await until(() => player().played.length === 2);
    expect(await playedValue(1)).toBe(4);
    player().finish();
  });

  it("barge-in answers cancelled, not upstream_error, for a line whose synthesis then fails", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 503, body: "kokoro is down", delayMs: 100 });
    const saying = H().call("say", { meeting_id: id, text: S1 });
    await until(() => tts.requests.length === 1);
    expect(await H().call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 1 });
    expect(await saying).toEqual({ ok: true, queued: true, cancelled: true });
    expect(player().played).toHaveLength(0);
  });

  it("barge-in cancels nothing when the bot has no voice", async () => {
    await boot();
    const id = await joinDiscord();
    expect(await H().call("say.cancel", { meeting_id: id })).toEqual({ ok: true, cancelled: 0 });
  });

  it("speaks a line sentence by sentence: the first plays while the second is still synthesized", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 200, body: clip(1), delayMs: 60 });
    tts.byInput.set(S2, { status: 200, body: clip(2), delayMs: 250 });
    const saying = H().call("say", { meeting_id: id, text: `${S1}  ${S2}` });
    await until(() => tts.requests.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    // One request at a time: the second sentence is not asked for while the first is synthesized.
    expect(tts.requests.map((r) => r.body.input)).toEqual([S1]);
    const said = await saying;
    // The answer came once the first sentence was ready, so the line's length is not known yet.
    expect(said).toEqual({
      ok: true,
      queued: true,
      first_audio_ms: expect.any(Number),
      synth_ms: said.first_audio_ms,
      cached: false,
    });
    await until(() => player().played.length === 1);
    expect(await playedValue(0)).toBe(1);
    await until(() => tts.requests.length === 2);
    expect(tts.requests.map((r) => r.body.input)).toEqual([S1, S2]);
    // The second sentence is still on its way while the first plays.
    expect(tts.byInput.get(S2)?.delayMs).toBeGreaterThan(said.first_audio_ms as number);
    player().finish();
    await until(() => player().played.length === 2);
    expect(await playedValue(1)).toBe(2);
    player().finish();

    // Said again: both sentences come from the cache, at once and with the line's real length.
    expect(await H().call("say", { meeting_id: id, text: `${S1} ${S2}` })).toEqual({
      ok: true,
      queued: true,
      duration_ms: CLIP_MS * 2,
      first_audio_ms: expect.any(Number),
      synth_ms: 0,
      cached: true,
    });
    expect(tts.requests).toHaveLength(2);
    await until(() => player().played.length === 3);
    expect(await playedValue(2)).toBe(1);
    player().finish();
    await until(() => player().played.length === 4);
    expect(await playedValue(3)).toBe(2);
    player().finish();
  });

  it("answers upstream_error and plays nothing of a line whose first sentence fails", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 503, body: "kokoro is down" });
    tts.byInput.set(S2, { status: 200, body: clip(2) });
    tts.byInput.set(S3, { status: 200, body: clip(3) });
    expect(await H().call("say", { meeting_id: id, text: `${S1} ${S2} ${S3}` })).toMatchObject({
      ok: false,
      error: { code: "upstream_error", message: expect.stringContaining("503") },
    });
    await new Promise((r) => setTimeout(r, 50));
    // The rest of the line was dropped without being synthesized.
    expect(tts.requests.map((r) => r.body.input)).toEqual([S1]);
    expect(player().played).toHaveLength(0);
    // The next line is not held up by it.
    expect(await H().call("say", { meeting_id: id, text: S3 })).toMatchObject({ ok: true });
    await until(() => player().played.length === 1);
    expect(await playedValue(0)).toBe(3);
    player().finish();
  });

  it("skips a later sentence that fails and plays the ones after it", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 200, body: clip(1) });
    tts.byInput.set(S2, { status: 503, body: "kokoro is down" });
    tts.byInput.set(S3, { status: 200, body: clip(3) });
    const said = await H().call("say", { meeting_id: id, text: `${S1} ${S2} ${S3}` });
    expect(said).toMatchObject({ ok: true, queued: true, cached: false });
    await until(() => tts.requests.length === 3);
    expect(tts.requests.map((r) => r.body.input)).toEqual([S1, S2, S3]);
    await until(() => player().played.length === 1);
    expect(await playedValue(0)).toBe(1);
    player().finish();
    await until(() => player().played.length === 2);
    expect(await playedValue(1)).toBe(3);
    player().finish();
    await new Promise((r) => setTimeout(r, 30));
    expect(player().played).toHaveLength(2);
    // The skipped sentence is counted even though the say call itself answered ok.
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_say_delivery_failures_total{reason="synthesize_skip"} 1');
    expect(metrics).toContain('quorum_tool_calls_total{tool="say",outcome="ok"} 1');
  });

  it("prewarms fixed lines so a later say needs no synthesis, and validates say.prewarm", async () => {
    await boot({ ...ttsEnv(), QUORUM_SAY_MAX_CHARS: "100", QUORUM_SAY_PREWARM_MAX_LINES: "2" });
    const id = await joinDiscord({ voice_id: "bf_emma" });
    for (const texts of [
      undefined,
      "Hello.",
      [],
      ["Hello.", 7],
      ["Hello.", "   "],
      ["x".repeat(101)],
      ["one.", "two.", "three."],
    ]) {
      expect(await H().call("say.prewarm", { meeting_id: id, texts })).toMatchObject({
        ok: false,
        error: {
          code: "invalid_argument",
          message: expect.stringContaining("texts must be 1 to 2"),
        },
      });
    }
    expect(await H().call("say.prewarm", { meeting_id: "m_missing", texts: [S1] })).toMatchObject({
      error: { code: "not_found" },
    });
    expect(tts.requests).toHaveLength(0);

    tts.byInput.set(S1, { status: 200, body: clip(1) });
    tts.byInput.set(S2, { status: 200, body: clip(2) });
    expect(
      await H().call("say.prewarm", { meeting_id: id, texts: [`  ${S1} ${S2} `, "Leaving now."] }),
    ).toEqual({ ok: true, queued: 3 });
    await until(() => tts.requests.length === 3);
    await new Promise((r) => setTimeout(r, 30));
    expect(tts.requests.map((r) => [r.body.input, r.body.voice])).toEqual([
      [S1, "bf_emma"],
      [S2, "bf_emma"],
      ["Leaving now.", "bf_emma"],
    ]);
    // Nothing plays until the line is said.
    expect(player().played).toHaveLength(0);
    expect(await H().call("say.prewarm", { meeting_id: id, texts: [S1, "Leaving now."] })).toEqual({
      ok: true,
      queued: 0,
    });
    expect(await H().call("say", { meeting_id: id, text: `${S1} ${S2}` })).toEqual({
      ok: true,
      queued: true,
      duration_ms: CLIP_MS * 2,
      first_audio_ms: expect.any(Number),
      synth_ms: 0,
      cached: true,
    });
    expect(tts.requests).toHaveLength(3);
    await until(() => player().played.length === 1);
    expect(await playedValue(0)).toBe(1);

    expect(await H().call("meeting.delete", { meeting_id: id })).toMatchObject({ ok: true });
    const id2 = await joinDiscord();
    expect(await H().call("meeting.leave", { meeting_id: id2 })).toMatchObject({ ok: true });
    expect(await H().call("say.prewarm", { meeting_id: id2, texts: [S3] })).toMatchObject({
      error: { code: "not_live" },
    });
  });

  it("waits on meeting.leave for the speech that is playing, then leaves", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    expect(await H().call("say", { meeting_id: id, text: "Leaving now." })).toMatchObject({
      ok: true,
    });
    await until(() => player().played.length === 1);
    let left = false;
    const leaving = H()
      .call("meeting.leave", { meeting_id: id })
      .then((r) => {
        left = true;
        return r;
      });
    await new Promise((r) => setTimeout(r, 60));
    expect(left).toBe(false);
    expect(H().q.quorum.registry.get(id)?.state).toBe("live");
    expect(rt.connections[0]?.destroyed).toBe(false);
    expect(player().stops).toBe(0);
    player().finish();
    expect(await leaving).toEqual({ ok: true, state: "ended" });
    expect(H().q.quorum.registry.get(id)?.reason).toBe("left");
    expect(rt.connections[0]?.destroyed).toBe(true);
  });

  it("bounds that wait by QUORUM_LEAVE_DRAIN_TIMEOUT_MS, and does not wait at all with 0", async () => {
    const drainMs = 120;
    await boot({ ...ttsEnv(), QUORUM_LEAVE_DRAIN_TIMEOUT_MS: String(drainMs) });
    const id = await joinDiscord();
    await H().call("say", { meeting_id: id, text: "This clip never finishes." });
    await until(() => player().played.length === 1);
    const started = Date.now();
    expect(await H().call("meeting.leave", { meeting_id: id })).toEqual({
      ok: true,
      state: "ended",
    });
    // Timers may fire a millisecond early.
    expect(Date.now() - started).toBeGreaterThanOrEqual(drainMs - 5);
    expect(player().stops).toBe(1);
    expect(rt.connections[0]?.destroyed).toBe(true);
    await H().close();

    await boot({ ...ttsEnv(), QUORUM_LEAVE_DRAIN_TIMEOUT_MS: "0" });
    const id2 = await joinDiscord();
    await H().call("say", { meeting_id: id2, text: "This clip never finishes." });
    await until(() => player().played.length === 1);
    expect(await H().call("meeting.leave", { meeting_id: id2 })).toEqual({
      ok: true,
      state: "ended",
    });
    expect(player().stops).toBe(1);
  });

  it("still stops at once on /hive leave and on delete, even while a meeting.leave is waiting", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    await H().call("say", { meeting_id: id, text: "This clip never finishes." });
    await until(() => player().played.length === 1);
    const leaving = H().call("meeting.leave", { meeting_id: id });
    await new Promise((r) => setTimeout(r, 30));
    const cmd = interaction({ sub: "leave" });
    rt.client.emit("interactionCreate", cmd);
    await until(() => cmd.replies.length === 1);
    expect(H().q.quorum.registry.get(id)?.reason).toBe("leave_command");
    expect(rt.connections[0]?.destroyed).toBe(true);
    expect(player().stops).toBe(1);
    // The waiting leave returns with the meeting as the command left it: one ended event.
    expect(await leaving).toEqual({ ok: true, state: "ended" });
    expect(H().q.quorum.registry.get(id)?.reason).toBe("leave_command");
    await new Promise((r) => setTimeout(r, 30));
    expect(sse.events.filter((e) => e.type === "state" && e.state === "ended")).toMatchObject([
      { reason: "leave_command" },
    ]);
    sse.close();

    const id2 = await joinDiscord();
    await H().call("say", { meeting_id: id2, text: "This clip never finishes." });
    await until(() => player(1).played.length === 1);
    expect(await H().call("meeting.delete", { meeting_id: id2 })).toMatchObject({ ok: true });
    expect(player(1).stops).toBe(1);
    expect(rt.connections[1]?.destroyed).toBe(true);
  });

  it("stops speech on leave, survives a playback error, and enforces the text cap", async () => {
    await boot({
      ...ttsEnv(),
      QUORUM_SAY_MAX_CHARS: "10",
      // The clip below never finishes, so the leave stops it after this wait.
      QUORUM_LEAVE_DRAIN_TIMEOUT_MS: "50",
    });
    const id = await joinDiscord();
    expect(await H().call("say", { meeting_id: id, text: "x".repeat(11) })).toMatchObject({
      error: { code: "invalid_argument" },
    });
    expect(tts.requests).toHaveLength(0);
    player().playError = new Error("player broke");
    expect(await H().call("say", { meeting_id: id, text: "oops" })).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    player().playError = undefined;
    expect(await H().call("say", { meeting_id: id, text: "again" })).toMatchObject({ ok: true });
    await until(() => player().played.length === 1);
    player().emit("error", new Error("resource ended early"));
    expect(await H().call("meeting.leave", { meeting_id: id })).toMatchObject({ ok: true });
    expect(player().stops).toBeGreaterThanOrEqual(1);
    expect(await H().call("say", { meeting_id: id, text: "late" })).toMatchObject({
      error: { code: "not_live" },
    });
  });

  it("stays muted and answers platform_unavailable without QUORUM_TTS_URL", async () => {
    await boot();
    const id = await joinDiscord();
    expect(rt.connections[0]?.joinOpts?.selfMute).toBe(true);
    expect(rt.players).toHaveLength(0);
    expect(await H().call("say", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "platform_unavailable", message: expect.stringContaining("QUORUM_TTS_URL") },
    });
    expect(await H().call("say.prewarm", { meeting_id: id, texts: ["Hello."] })).toEqual({
      ok: true,
      queued: 0,
    });
  });
});

describe("Discord typed chat", () => {
  it("emits chat events for people typing in the voice channel's text chat only", async () => {
    await boot();
    expect(rt.client.opts).toEqual({ messageContent: true });
    const id = await joinDiscord();
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    rt.client.emit("messageCreate", message({ content: "  can hive take notes?  " }));
    rt.client.emit("messageCreate", message({ channelId: "333333", content: "other channel" }));
    rt.client.emit("messageCreate", message({ guildId: "999999", content: "other guild" }));
    rt.client.emit("messageCreate", message({ bot: true, authorId: "500009", content: "a bot" }));
    rt.client.emit("messageCreate", message({ authorId: "424242", content: "ourselves" }));
    rt.client.emit("messageCreate", message({ webhookId: "77777", content: "a webhook" }));
    rt.client.emit("messageCreate", message({ content: "   " }));
    rt.client.emit(
      "messageCreate",
      message({ authorId: "500077", member: null, content: "no member" }),
    );
    await sse.waitFor((e) => e.filter((x) => x.type === "chat").length === 2);
    await new Promise((r) => setTimeout(r, 20));
    const chats = sse.events.filter((e) => e.type === "chat");
    expect(chats).toEqual([
      {
        type: "chat",
        meeting_id: id,
        seq: 1,
        author: { id: "500001", name: "Ana" },
        text: "can hive take notes?",
        at: "2026-11-16T12:00:00.000Z",
      },
      expect.objectContaining({
        seq: 2,
        author: { id: "500077", name: "Ana G" },
        text: "no member",
      }),
    ]);
    sse.close();
    await H().call("meeting.leave", { meeting_id: id });
    rt.client.emit("messageCreate", message({ content: "after leave" }));
  });

  it("logs in again without MessageContent when Discord refuses the intent, keeping voice", async () => {
    const lines: string[] = [];
    const r0 = fakeRuntime();
    r0.client.rejectIntents = true;
    const a = new DiscordAdapter({
      runtime: r0,
      registry: new Registry(1000),
      log: createLogger("debug", (l) => lines.push(l)),
      config: loadConfig({ QUORUM_DISCORD_COMMANDS: "off" }),
      transcriber: undefined,
    });
    await a.start("t");
    expect(a.isReady).toBe(true);
    expect(r0.clients.map((c) => c.opts)).toEqual([
      { messageContent: true },
      { messageContent: false },
    ]);
    expect(r0.clients[0]?.destroyed).toBe(true);
    expect(lines.filter((l) => l.includes("MessageContent intent is not enabled"))).toHaveLength(1);
    // The login-phase close (4014) belongs to the login path, not to the gateway gauge.
    expect(lines.filter((l) => l.includes("gateway connection lost"))).toHaveLength(0);
    await a.close();
    expect(r0.clients[1]?.destroyed).toBe(true);

    const r1 = fakeRuntime();
    r1.client.loginError = new Error("Used disallowed intents");
    const b = new DiscordAdapter({
      runtime: r1,
      registry: new Registry(1000),
      log: silentLogger,
      config: loadConfig({ QUORUM_DISCORD_COMMANDS: "off" }),
      transcriber: undefined,
    });
    // The first client rejects login outright; the replacement (a fresh FakeClient) logs in.
    await b.start("t");
    expect(b.isReady).toBe(true);
    expect(r1.clients.map((c) => c.opts)).toEqual([
      { messageContent: true },
      { messageContent: false },
    ]);
  });

  it("still fails on other login errors", async () => {
    const r0 = fakeRuntime();
    r0.client.loginError = new Error("TOKEN_INVALID");
    const a = new DiscordAdapter({
      runtime: r0,
      registry: new Registry(1000),
      log: silentLogger,
      config: loadConfig({}),
      transcriber: undefined,
    });
    await expect(a.start("t")).rejects.toThrow("TOKEN_INVALID");
  });
});

describe("/hive slash commands", () => {
  it("raises a requested event hive approves with meeting.join, and /hive leave removes the bot", async () => {
    await boot();
    const all = await openSse(`${H().q.url}/events`);
    const i1 = interaction({ sub: "join" });
    rt.client.emit("interactionCreate", i1);
    await all.waitFor((e) => e.some((x) => x.state === "requested"));
    const req = all.events.find((x) => x.state === "requested");
    expect(req).toMatchObject({
      type: "state",
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
      requested_by: { id: "900001", name: "Requester" },
    });
    expect(i1.replies[0]).toMatchObject({
      flags: 64,
      content: expect.stringContaining("Asked hive to join"),
    });

    const again = interaction({ sub: "join" });
    rt.client.emit("interactionCreate", again);
    await until(() => again.replies.length === 1);
    expect(again.replies[0]?.content).toMatch(/waiting for approval/);

    const approved = await H().call("meeting.join", {
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
    });
    expect(approved).toMatchObject({ ok: true, meeting_id: req?.meeting_id, state: "live" });

    const here = interaction({ sub: "join" });
    rt.client.emit("interactionCreate", here);
    await until(() => here.replies.length === 1);
    expect(here.replies[0]?.content).toMatch(/already here/);

    const leave = interaction({ sub: "leave", channelId: null });
    rt.client.emit("interactionCreate", leave);
    await until(() => leave.replies.length === 1);
    expect(H().q.quorum.registry.get(req?.meeting_id as string)?.reason).toBe("leave_command");
    expect(rt.connections[0]?.destroyed).toBe(true);
    all.close();
  });

  it("logs transcript buffer overflow on a meeting born from /hive join (#259)", async () => {
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      debug: () => undefined,
      info: (msg, fields) => lines.push({ msg, fields }),
      warn: () => undefined,
      error: () => undefined,
    };
    await boot({ QUORUM_TRANSCRIPT_BUFFER: "2" }, log);
    // The slash command creates the Meeting; approving it reuses that exact instance, so the
    // eviction wiring has to live on the adapter's construction too, not only the service's.
    rt.client.emit("interactionCreate", interaction({ sub: "join" }));
    await until(() =>
      H()
        .q.quorum.registry.all()
        .some((m) => m.state === "requested"),
    );
    const requested = H()
      .q.quorum.registry.all()
      .find((m) => m.state === "requested");
    const approved = await H().call("meeting.join", {
      platform: "discord",
      guild_id: GUILD,
      channel_id: CHANNEL,
    });
    expect(approved).toMatchObject({ ok: true, meeting_id: requested?.id, state: "live" });

    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");
    const speakers = ["500010", "500011", "500012"];
    for (const userId of speakers) {
      channel.members.set(userId, member(userId, `Sim ${userId.slice(-1)}`, true));
      conn.speaking.emit("start", userId);
      const stream = conn.streams.get(userId);
      for (let i = 0; i < 25; i++) stream?.emit("data", pcm48(20));
      stream?.emit("end");
    }
    await until(() => H().q.quorum.registry.get(requested?.id as string)?.lastSeq === 3);

    // Seq 1 was evicted from both bounded buffers (QUORUM_TRANSCRIPT_BUFFER=2).
    const tr = await H().call("transcript.read", { meeting_id: requested?.id as string });
    expect(tr).toMatchObject({ ok: true, next_seq: 3, truncated: true });
    const overflows = lines.filter(
      (l) => l.msg === "transcript buffer overflow: oldest history dropped",
    );
    expect(overflows.map((l) => l.fields?.buffer).sort()).toEqual(["replay", "segments"]);
    for (const line of overflows) {
      expect(line.fields).toMatchObject({
        meeting_id: requested?.id,
        from_seq: 1,
        buffer_size: 2,
      });
    }
  });

  it("lets hive decline a request, expires stale ones, and answers misuse", async () => {
    await boot({ QUORUM_DISCORD_REQUEST_TTL_S: "1" });
    rt.client.emit("interactionCreate", interaction({ sub: "join" }));
    await until(() => H().q.quorum.registry.all().length === 1);
    const pending = H().q.quorum.registry.all()[0];
    expect(await H().call("meeting.leave", { meeting_id: pending?.id })).toEqual({
      ok: true,
      state: "ended",
    });
    expect(pending?.reason).toBe("declined");

    rt.client.emit("interactionCreate", interaction({ sub: "join", channelId: "444444" }));
    await until(() =>
      H()
        .q.quorum.registry.all()
        .some((m) => m.channelId === "444444"),
    );
    const stale = H()
      .q.quorum.registry.all()
      .find((m) => m.channelId === "444444");
    await until(() => stale?.state === "ended", 2500);
    expect(stale?.reason).toBe("request_expired");

    const cases = [
      [interaction({ sub: "join", channelId: null }), /Join a voice channel first/],
      [interaction({ sub: "join", guildId: null }), /in a server/],
      [interaction({ sub: "leave" }), /not in a voice channel/],
    ] as const;
    for (const [i, msg] of cases) {
      rt.client.emit("interactionCreate", i);
      await until(() => i.replies.length === 1);
      expect(i.replies[0]?.content).toMatch(msg);
    }
    const other = interaction({ sub: "join", command: "other" });
    const notChat = interaction({ sub: "join", chat: false });
    const unknownSub = interaction({ sub: "dance" });
    rt.client.emit("interactionCreate", other);
    rt.client.emit("interactionCreate", notChat);
    rt.client.emit("interactionCreate", unknownSub);
    const broken = interaction({ sub: "join", channelId: null });
    broken.reply = async () => {
      throw new Error("interaction expired");
    };
    rt.client.emit("interactionCreate", broken);
    await new Promise((r) => setTimeout(r, 20));
    expect(other.replies.length + notChat.replies.length + unknownSub.replies.length).toBe(0);
  });
});

describe("DiscordAdapter lifecycle", () => {
  function adapter(rt0: FakeRuntime, env: Record<string, string> = {}) {
    const config = loadConfig({ QUORUM_TRANSCRIBE_URL: "http://stt", ...env });
    const lines: string[] = [];
    const a = new DiscordAdapter({
      runtime: rt0,
      registry: new Registry(1000),
      log: createLogger("debug", (l) => lines.push(l)),
      config,
      transcriber: undefined,
    });
    return { a, lines };
  }

  it("registers global commands, skips with off, and logs registration failures", async () => {
    const r1 = fakeRuntime();
    const { a } = adapter(r1, { QUORUM_DISCORD_COMMANDS: "global" });
    await a.start("t");
    expect(a.isReady).toBe(true);
    expect(r1.client.appCommands).toEqual([[HIVE_COMMAND]]);
    const g = new FakeGuild("777777");
    r1.client.emit("guildCreate", g);
    expect(g.commandSets).toEqual([]);
    await a.close();
    expect(r1.client.destroyed).toBe(true);

    const r2 = fakeRuntime();
    const { a: off } = adapter(r2, { QUORUM_DISCORD_COMMANDS: "off" });
    await off.start("t");
    expect(r2.client.appCommands).toEqual([]);

    const r3 = fakeRuntime();
    const bad = new FakeGuild("888888");
    bad.commandError = new Error("Missing Access");
    r3.client.guildMap.set(bad.id, bad);
    const { a: guildScoped, lines } = adapter(r3);
    await guildScoped.start("t");
    expect(lines.some((l) => l.includes("Missing Access"))).toBe(true);
    const late = new FakeGuild("999999");
    r3.client.emit("guildCreate", late);
    await until(() => late.commandSets.length === 1);

    const r4 = fakeRuntime();
    r4.client.application.commands.set = async () => {
      throw new Error("global refused");
    };
    const { a: g4, lines: l4 } = adapter(r4, { QUORUM_DISCORD_COMMANDS: "global" });
    await g4.start("t");
    expect(l4.some((l) => l.includes("global refused"))).toBe(true);
  });

  it("registers and answers the command under QUORUM_DISCORD_COMMAND_NAME", async () => {
    const r = fakeRuntime();
    const g = new FakeGuild("777777");
    r.client.guildMap.set(g.id, g);
    const { a } = adapter(r, { QUORUM_DISCORD_COMMAND_NAME: "notes" });
    await a.start("t");
    expect(g.commandSets).toEqual([[discordCommand("notes")]]);
    expect(discordCommand("notes").description).toBe(
      "Ask notes to take notes in your voice channel",
    );

    const old = interaction({ sub: "join", command: "hive" });
    r.client.emit("interactionCreate", old);
    const cases = [
      [interaction({ sub: "join", command: "notes", guildId: null }), "Use /notes in a server."],
      [
        interaction({ sub: "join", command: "notes", channelId: null }),
        "Join a voice channel first, then run /notes join.",
      ],
      [interaction({ sub: "leave", command: "notes" }), "Notes is not in a voice channel here."],
      [
        interaction({ sub: "join", command: "notes" }),
        "Asked notes to join this voice channel. It joins once approved.",
      ],
      [interaction({ sub: "join", command: "notes" }), "Notes is already waiting for approval."],
    ] as const;
    for (const [i, msg] of cases) {
      r.client.emit("interactionCreate", i);
      await until(() => i.replies.length === 1);
      expect(i.replies[0]?.content).toBe(msg);
    }
    expect(old.replies).toEqual([]);
    await a.close();
  });

  it("answers platform_unavailable before login completes and ends live meetings on close", async () => {
    await boot();
    const id = await joinDiscord();
    await H().q.close();
    expect(H().q.quorum.registry.get(id)?.reason).toBe("shutdown");
    expect(rt.client.destroyed).toBe(true);
    h = await startHarness(
      { QUORUM_DISCORD_TOKEN_FILE: writeSecret(tempDir(), "d", "tok") },
      discordAdapters(async () => {
        const slow = fakeRuntime();
        slow.client.login = () => new Promise(() => undefined);
        return slow;
      }),
    );
    expect(
      await H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
    ).toMatchObject({
      error: { code: "platform_unavailable", message: expect.stringContaining("still connecting") },
    });
  });
});

describe("Discord listening tone", () => {
  const toneFrames = (): Buffer[] => pcmFrames(upsampleToStereo48k(renderListeningTone()));

  it("plays the chime at once as 48 kHz stereo Opus and answers played:true", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
    expect(player().played.length).toBe(1);
    const got = await packets(player().played[0] as never);
    expect(got.length).toBe(toneFrames().length);
    expect(tts.requests.length).toBe(0);
    expect(rt.encodersFreed).toBe(1);
    // While it plays a second request is dropped; once it finished, the next one plays.
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: false });
    player().finish();
    await new Promise((r) => setImmediate(r));
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
    expect(player().played.length).toBe(2);
    player().finish();
  });

  it("is dropped while a line is queued or playing, and never queues behind it", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    tts.replies.push({ status: 200, body: clip(1) });
    await H().call("say", { meeting_id: id, text: "Hello, I am Betty." });
    await until(() => player().played.length === 1);
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: false });
    expect(player().played.length).toBe(1);
    player().finish();
  });

  it("is cut cleanly when a line starts during it, and the line plays", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    expect(await H().call("say.tone", { meeting_id: id })).toMatchObject({ played: true });
    tts.replies.push({ status: 200, body: clip(7) });
    await H().call("say", { meeting_id: id, text: "Hello, I am Betty." });
    expect(player().stops).toBe(1);
    await until(() => player().played.length === 2);
    expect(await playedValue(1)).toBe(7);
    player().finish();
  });

  it("is dropped when the bot has no voice (no TTS) and when the bot is no longer in the channel", async () => {
    await boot();
    const id = await joinDiscord();
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: false });
    await H().call("meeting.leave", { meeting_id: id });
    expect(await H().call("say.tone", { meeting_id: id })).toMatchObject({
      ok: false,
      error: { code: "not_live" },
    });
    const meeting = H().q.quorum.registry.get(id);
    const adapter = H().q.quorum["adapter"]("discord");
    expect(await adapter.tone?.(meeting as never)).toBe(false);
  });

  it("answers without an error when the player fails, and frees the player for the next tone", async () => {
    await boot(ttsEnv());
    const id = await joinDiscord();
    player().playError = new Error("boom");
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
    // The failed play frees the player: a tone right after is allowed again.
    await new Promise((r) => setImmediate(r));
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
  });
});

describe("Discord voice watchdog", () => {
  function lines(): { push(l: string): void; warns(): string[] } {
    const out: string[] = [];
    return { push: (l) => out.push(l), warns: () => out.filter((l) => l.includes('"warn"')) };
  }

  /** A meeting that stalls with no event at all, exactly like the live 2026-12-02 incident. */
  function stall(conn: { state: { status: string } }): void {
    conn.state.status = "signalling";
  }

  it("warns, rejoins the channel once and recovers reception when the connection stalls silently", async () => {
    const log = lines();
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" }, createLogger("info", log.push));
    const id = await joinDiscord();
    const first = rt.connections[0];
    if (!first) throw new Error("no connection");
    stall(first);
    await until(() => rt.connections.length === 2, 5000);
    expect(first.destroyed).toBe(true);
    expect(log.warns().some((l) => l.includes("voice connection stalled"))).toBe(true);
    expect(log.warns().some((l) => l.includes('"status":"signalling"'))).toBe(true);
    expect(log.warns().some((l) => l.includes(`"guild_id":"${GUILD}"`))).toBe(true);
    // The meeting never pretended to be over: it stayed live and the new connection hears speech.
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    const conn = rt.connections[1];
    conn?.speaking.emit("start", "500001");
    const s = conn?.streams.get("500001");
    for (let i = 0; i < 25; i++) s?.emit("data", pcm48(20));
    s?.emit("end");
    await sse.waitFor((e) => e.some((x) => x.type === "segment"));
    expect(sse.events.find((e) => e.type === "segment")).toMatchObject({
      speaker: { id: "500001", name: "Ana" },
      text: "hello from discord",
    });
    sse.close();
  });

  it("fails the meeting as audio_connection_lost when the rejoin cannot re-establish voice", async () => {
    const log = lines();
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" }, createLogger("info", log.push));
    const id = await joinDiscord();
    const sse = await openSse(`${H().q.url}/events?meeting_id=${id}`);
    rt.readyError = true; // the rejoin's connection never becomes Ready
    stall(rt.connections[0] as { state: { status: string } });
    await until(() => H().q.quorum.registry.get(id)?.state === "failed", 5000);
    expect(H().q.quorum.registry.get(id)?.reason).toBe("audio_connection_lost");
    expect(log.warns().some((l) => l.includes("audio connection was lost"))).toBe(true);
    for (const c of rt.connections) expect(c.destroyed).toBe(true);
    // hive sees the failed state on /events, so it can surface the loss and re-invite.
    await sse.waitFor((e) => e.some((x) => x.type === "state" && x.state === "failed"));
    expect(sse.events.find((e) => e.type === "state" && e.state === "failed")).toMatchObject({
      reason: "audio_connection_lost",
    });
    expect(await H().call("chat.post", { meeting_id: id, text: "x" })).toMatchObject({
      error: { code: "not_live" },
    });
    sse.close();
  });

  it("fails the meeting without a second rejoin when the connection dies again", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" });
    const id = await joinDiscord();
    stall(rt.connections[0] as { state: { status: string } });
    await until(() => rt.connections.length === 2, 5000);
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    stall(rt.connections[1] as { state: { status: string } });
    await until(() => H().q.quorum.registry.get(id)?.state === "failed", 5000);
    expect(H().q.quorum.registry.get(id)?.reason).toBe("audio_connection_lost");
    expect(rt.connections).toHaveLength(2); // no second rejoin was attempted
    expect(rt.connections[1]?.destroyed).toBe(true);
  });

  it("leaves a quiet room alone: a Ready connection is healthy however long the silence", async () => {
    const log = lines();
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" }, createLogger("info", log.push));
    const id = await joinDiscord();
    // Nobody speaks for well past the watchdog window.
    await new Promise((r) => setTimeout(r, 1700));
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(rt.connections).toHaveLength(1);
    // The harness's MCP client opens GET /mcp, which quorum refuses with a rate-limited warn; that
    // is the transport, not the voice connection this test is about.
    expect(log.warns().filter((l) => !l.includes("mcp request rejected"))).toHaveLength(0);
  });

  it("rides out a brief disconnect that recovers on its own", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" });
    const id = await joinDiscord();
    const conn = rt.connections[0];
    rt.recover = true; // @discordjs/voice's own reconnect succeeds
    conn?.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    conn?.emit("stateChange", { status: "disconnected" }, { status: "signalling" });
    conn?.emit("stateChange", { status: "signalling" }, { status: "ready" });
    await new Promise((r) => setTimeout(r, 1700));
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(rt.connections).toHaveLength(1);
  });

  it("does nothing when the watchdog is off (QUORUM_DISCORD_AUDIO_WATCHDOG_S=0)", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0" });
    const id = await joinDiscord();
    stall(rt.connections[0] as { state: { status: string } });
    await new Promise((r) => setTimeout(r, 1700));
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(rt.connections).toHaveLength(1);
    expect(rt.connections[0]?.destroyed).toBe(false);
  });

  it("ignores late state changes of the connection a rejoin replaced", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" });
    const id = await joinDiscord();
    const old = rt.connections[0];
    if (!old) throw new Error("no connection");
    stall(old);
    await until(() => rt.connections.length === 2, 5000);
    // Events from the retired connection must not end or fail the meeting.
    old.emit("stateChange", { status: "destroyed" }, { status: "destroyed" });
    old.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(H().q.quorum.registry.get(id)?.reason).toBeUndefined();
  });

  it("ignores the replaced connection's events while a rejoin is in flight", async () => {
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" });
    const id = await joinDiscord();
    const old = rt.connections[0];
    if (!old) throw new Error("no connection");
    const fetch = rt.client.guilds.fetch.bind(rt.client.guilds);
    rt.client.guilds.fetch = async (gid: string) => {
      // Fires while the rejoin has already torn the old connection down.
      old.emit("stateChange", { status: "signalling" }, { status: "destroyed" });
      await new Promise((r) => setTimeout(r, 60));
      return fetch(gid);
    };
    stall(old);
    await until(() => rt.connections.length === 2, 5000);
    expect((await H().call("meeting.status", { meeting_id: id })).state).toBe("live");
    expect(H().q.quorum.registry.get(id)?.reason).toBeUndefined();
  });

  it("clears the watchdog of a live record a later join replaced, and of a meeting that ended", async () => {
    const rt2 = fakeRuntime();
    const g2 = new FakeGuild(GUILD);
    const c2 = new FakeChannel(CHANNEL);
    c2.members.set("500001", member("500001", "Ana"));
    g2.channelsById.set(CHANNEL, c2);
    rt2.client.guildMap.set(GUILD, g2);
    const registry2 = new Registry(1000);
    const adapter = new DiscordAdapter({
      runtime: rt2,
      registry: registry2,
      log: silentLogger,
      config: loadConfig({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "1" }),
      transcriber: { transcribe: async () => "x" } as unknown as Transcriber,
    });
    await adapter.start("t");
    const meeting = new Meeting({ platform: "discord", bufferSize: 10 });
    meeting.guildId = GUILD;
    meeting.channelId = CHANNEL;
    registry2.add(meeting);

    // A join that replaces the meeting's live record must retire the old record's watchdog: it
    // must not rejoin a connection the newer record owns. (The service never joins a Discord
    // meeting twice; the adapter still defends itself.)
    await adapter.join(meeting, { displayName: "Hive notes", voice: false });
    stall(rt2.connections[0] as { state: { status: string } });
    await adapter.join(meeting, { displayName: "Hive notes", voice: false });
    expect(rt2.connections).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 1700));
    expect(meeting.state).toBe("live");
    expect(rt2.connections).toHaveLength(2); // the stale watchdog did not rejoin

    // A meeting that ended outside the adapter's teardown is likewise left alone by the tick.
    const second = new Meeting({ platform: "discord", bufferSize: 10 });
    second.guildId = GUILD;
    second.channelId = CHANNEL;
    registry2.add(second);
    await adapter.join(second, { displayName: "Hive notes", voice: false });
    second.setState("ended", "left");
    stall(rt2.connections[2] as { state: { status: string } });
    await new Promise((r) => setTimeout(r, 1700));
    expect(rt2.connections).toHaveLength(3); // the tick cleared the watchdog instead of rejoining

    // A meeting that lost its channel addressing fails as audio_connection_lost.
    const third = new Meeting({ platform: "discord", bufferSize: 10 });
    third.guildId = GUILD;
    third.channelId = CHANNEL;
    registry2.add(third);
    await adapter.join(third, { displayName: "Hive notes", voice: false });
    third.channelId = undefined;
    stall(rt2.connections[3] as { state: { status: string } });
    await until(() => third.state === "failed", 5000);
    expect(third.reason).toBe("audio_connection_lost");

    // A channel that stopped being a voice channel cannot be rejoined either.
    const fourth = new Meeting({ platform: "discord", bufferSize: 10 });
    fourth.guildId = GUILD;
    fourth.channelId = CHANNEL;
    registry2.add(fourth);
    await adapter.join(fourth, { displayName: "Hive notes", voice: false });
    c2.voice = false;
    stall(rt2.connections[4] as { state: { status: string } });
    await until(() => fourth.state === "failed", 5000);
    expect(fourth.reason).toBe("audio_connection_lost");
    await adapter.close();
  });
});

describe("Discord gateway observability", () => {
  /** The discord gauge from /metrics: the meeting-degraded runbook's health signal. */
  async function gauge(): Promise<number> {
    const text = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    return Number(/quorum_adapter_connected\{adapter="discord"\} (\d)/.exec(text)?.[1]);
  }

  async function untilGauge(want: number, timeoutMs = 4000): Promise<void> {
    const start = Date.now();
    while ((await gauge()) !== want) {
      if (Date.now() - start > timeoutMs) throw new Error(`gauge did not reach ${want}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  it("logs the loss, drops the gauge past the grace and restores it on resume", async () => {
    const out: string[] = [];
    await boot(
      { QUORUM_DISCORD_GATEWAY_GRACE_S: "1" },
      createLogger("info", (l) => out.push(l)),
    );
    const warns = () => out.filter((l) => l.includes('"warn"'));
    expect(await gauge()).toBe(1);

    rt.client.emit("shardDisconnect", { code: 1006 }, 0);
    expect(warns().some((l) => l.includes("gateway connection lost"))).toBe(true);
    expect(warns().some((l) => l.includes('"code":1006'))).toBe(true);
    // Within the grace the gauge stays up: discord.js reconnects on its own.
    rt.client.emit("shardReconnecting", 0);
    expect(out.some((l) => l.includes("gateway reconnecting"))).toBe(true);
    expect(await gauge()).toBe(1);

    await untilGauge(0);
    expect(warns().some((l) => l.includes("reporting disconnected"))).toBe(true);
    // A disconnect during an already-reported outage repeats the warn and changes nothing.
    rt.client.emit("shardDisconnect", { code: 1006 }, 0);
    expect(warns().filter((l) => l.includes("gateway connection lost"))).toHaveLength(2);
    expect(await gauge()).toBe(0);
    // What the runbook promises for a 0 gauge: Discord tools answer platform_unavailable.
    expect(
      await H().call("meeting.join", { platform: "discord", guild_id: GUILD, channel_id: CHANNEL }),
    ).toMatchObject({
      ok: false,
      error: { code: "platform_unavailable", message: expect.stringContaining("gateway") },
    });

    // A client error is logged, not an unhandled event on the client's emitter.
    rt.client.emit("error", new Error("read ECONNRESET"));
    expect(warns().some((l) => l.includes("gateway error"))).toBe(true);

    rt.client.emit("shardResume", 12, 0);
    expect(out.some((l) => l.includes("gateway connection resumed"))).toBe(true);
    expect(out.some((l) => l.includes("gateway connection re-established"))).toBe(true);
    expect(await gauge()).toBe(1);
    // The bot serves meetings again.
    await joinDiscord();
  });

  it("keeps the gauge up when the gateway resumes within the grace", async () => {
    const out: string[] = [];
    await boot(
      { QUORUM_DISCORD_GATEWAY_GRACE_S: "1" },
      createLogger("info", (l) => out.push(l)),
    );
    rt.client.emit("shardDisconnect", { code: 1000 }, 0);
    rt.client.emit("shardReconnecting", 0);
    rt.client.emit("shardResume", 3, 0);
    await new Promise((r) => setTimeout(r, 1300));
    expect(await gauge()).toBe(1);
    expect(out.some((l) => l.includes("reporting disconnected"))).toBe(false);
    await joinDiscord();
  });

  it("restores the gauge on a fresh ready after the session was invalidated", async () => {
    await boot({ QUORUM_DISCORD_GATEWAY_GRACE_S: "1" });
    // 4009: authentication timeout - discord.js re-identifies instead of resuming.
    rt.client.emit("shardDisconnect", { code: 4009 }, 0);
    await untilGauge(0);
    rt.client.emit("clientReady");
    expect(await gauge()).toBe(1);
    await joinDiscord();
  });

  it("never drops the gauge when the grace is turned off", async () => {
    await boot({ QUORUM_DISCORD_GATEWAY_GRACE_S: "0" });
    rt.client.emit("shardDisconnect", { code: 1006 }, 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(await gauge()).toBe(1);
    await joinDiscord();
  });
});

describe("discordAdapters factory", () => {
  const ctx = (env: Record<string, string>) => ({
    config: loadConfig(env),
    registry: new Registry(1000),
    log: silentLogger,
  });

  it("returns nothing without a token, an unreadable token or an unloadable runtime", async () => {
    expect(await discordAdapters(async () => fakeRuntime())(ctx({}))).toEqual({});
    expect(
      await discordAdapters(async () => fakeRuntime())(ctx({ QUORUM_DISCORD_TOKEN_FILE: "/nope" })),
    ).toEqual({});
    const tok = writeSecret(tempDir(), "t", "token");
    expect(
      await discordAdapters(async () => {
        throw new Error("Cannot find module '@snazzah/davey'");
      })(ctx({ QUORUM_DISCORD_TOKEN_FILE: tok })),
    ).toEqual({});
  });

  it("keeps the adapter registered when login fails", async () => {
    const rt0 = fakeRuntime();
    rt0.client.loginError = new Error("TOKEN_INVALID");
    const tok = writeSecret(tempDir(), "t", "token");
    const out = await discordAdapters(async () => rt0)(ctx({ QUORUM_DISCORD_TOKEN_FILE: tok }));
    expect(out.discord).toBeInstanceOf(DiscordAdapter);
    await new Promise((r) => setTimeout(r, 10));
    expect((out.discord as DiscordAdapter).isReady).toBe(false);
  });
});
