import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DiscordAdapter } from "../src/discord/adapter.js";
import { HIVE_COMMAND } from "../src/discord/shared.js";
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
  member,
  pcm48,
  type FakeRuntime,
} from "./helpers/fakeDiscord.js";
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

  it("sends the configured model names to the transcription and speech services", async () => {
    await boot({
      ...ttsEnv(),
      QUORUM_TRANSCRIBE_MODEL: "gateway/stt",
      QUORUM_TTS_MODEL: "gateway/tts",
    });
    const id = await joinDiscord();
    const conn = rt.connections[0];
    if (!conn) throw new Error("no connection");
    conn.speaking.emit("start", "500001");
    const stream = conn.streams.get("500001");
    for (let i = 0; i < 25; i++) stream?.emit("data", pcm48(20));
    stream?.emit("end");
    await until(() => stt.bodies.length === 1);
    expect(stt.bodies[0]?.body.toString("latin1")).toContain('name="model"\r\n\r\ngateway/stt\r\n');
    expect(await H().call("say", { meeting_id: id, text: "Hello." })).toMatchObject({ ok: true });
    expect(tts.requests[0]?.body).toMatchObject({ model: "gateway/tts" });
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
    await boot({ QUORUM_DISCORD_AUDIO_WATCHDOG_S: "0.1" });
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
