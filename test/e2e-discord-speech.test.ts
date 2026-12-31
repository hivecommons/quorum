import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { discordAdapters } from "../src/discord/index.js";
import type { DenoiseFactory } from "../src/discord/noise.js";
import { silentLogger, type Logger } from "../src/log.js";
import {
  FakeChannel,
  FakeGuild,
  FakeStt,
  FakeTts,
  fakeRuntime,
  interaction,
  member,
  packets,
  pcm24,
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

  it("counts a stalled clip the safety timer cuts: no idle, no error, one playback_error", async () => {
    const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    // A 100 ms grace keeps the safety timer's cut quick instead of waiting out the 5 s default.
    await boot(
      { ...ttsEnv(), QUORUM_DISCORD_PLAYBACK_GRACE_MS: "100" },
      {
        ...silentLogger,
        warn: (msg, fields) => warns.push({ msg, fields }),
      },
    );
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 200, body: clip(1) });
    expect(await H().call("say", { meeting_id: id, text: S1 })).toMatchObject({ ok: true });
    await until(() => player().played.length === 1);
    // The clip is never finished and the player never errors: the safety timer is the only
    // thing that ends it, and the stall is what the counter must now show (#545).
    await until(() => warns.some((w) => w.msg.includes("playback stalled")));
    const stalled = warns.filter((w) => w.msg.includes("playback stalled"));
    expect(stalled).toHaveLength(1);
    expect(stalled[0]?.fields).toMatchObject({ meeting_id: id });
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_say_delivery_failures_total{reason="playback_error"} 1');
    expect(metrics).toContain('quorum_tool_calls_total{tool="say",outcome="ok"} 1');
    player().finish();
  });

  it("names the meeting on every warn line of a say that fails after it answered ok", async () => {
    const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    await boot(ttsEnv(), {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, fields }),
    });
    const id = await joinDiscord();
    tts.byInput.set(S1, { status: 200, body: clip(1) });
    tts.byInput.set(S2, { status: 503, body: "kokoro is down" });
    // The player refuses the first sentence's resource; the second sentence is skipped.
    player().playError = new Error("the player refused the resource");
    await H().call("say", { meeting_id: id, text: `${S1} ${S2}`, confirm: false });
    await until(
      () =>
        warns.some((w) => w.msg.includes("could not be synthesized")) &&
        warns.some((w) => w.msg.includes("playback failed")),
    );
    player().emit("error", new Error("the opus stream broke"));
    const speech = warns.filter(
      (w) => w.msg.includes("could not be synthesized") || w.msg.includes("playback failed"),
    );
    expect(speech.length).toBeGreaterThanOrEqual(3);
    for (const w of speech) expect(w.fields).toMatchObject({ meeting_id: id });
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
    // S1 is slow enough that the 30 ms pause below cannot outlast it on a busy runner.
    tts.byInput.set(S1, { status: 200, body: clip(1), delayMs: 250 });
    tts.byInput.set(S2, { status: 200, body: clip(2), delayMs: 1000 });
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
    const warns: string[] = [];
    await boot(
      { ...ttsEnv(), QUORUM_LEAVE_DRAIN_TIMEOUT_MS: String(drainMs) },
      { ...silentLogger, warn: (msg) => void warns.push(msg) },
    );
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
    expect(warns).toContain("leave did not wait for pending speech or chat to finish");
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
    const warns: Record<string, unknown>[] = [];
    await boot(ttsEnv(), {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, ...(fields ?? {}) }),
    });
    const id = await joinDiscord();
    const metrics = async (): Promise<string> =>
      (
        await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).text();
    player().playError = new Error("boom");
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
    // The failed play frees the player: a tone right after is allowed again.
    await new Promise((r) => setImmediate(r));
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
    await new Promise((r) => setImmediate(r));
    expect(await metrics()).toContain(
      'quorum_say_tones_total{platform="discord",outcome="dropped"} 2',
    );
    expect(warns).toContainEqual({
      msg: "discord: listening tone not played",
      meeting_id: id,
      error: "Error: boom",
    });

    // A stream the player breaks on after taking it is dropped too; a finished one played.
    player().playError = undefined;
    await H().call("say.tone", { meeting_id: id });
    player().emit("error", new Error("resource ended early"));
    player().finish();
    await new Promise((r) => setImmediate(r));
    await H().call("say.tone", { meeting_id: id });
    player().finish();
    await new Promise((r) => setImmediate(r));
    const text = await metrics();
    expect(text).toContain('quorum_say_tones_total{platform="discord",outcome="dropped"} 3');
    expect(text).toContain('quorum_say_tones_total{platform="discord",outcome="played"} 1');
  });

  it("counts a stall as a tone drop, not a say delivery failure", async () => {
    const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    // A 100 ms grace keeps the safety timer's cut quick instead of waiting out the 5 s default.
    await boot(
      { ...ttsEnv(), QUORUM_DISCORD_PLAYBACK_GRACE_MS: "100" },
      {
        ...silentLogger,
        warn: (msg, fields) => warns.push({ msg, fields }),
      },
    );
    const id = await joinDiscord();
    expect(await H().call("say.tone", { meeting_id: id })).toEqual({ ok: true, played: true });
    // The tone is never finished and the player never errors, so the safety timer ends it: the
    // drop must stay a tone drop, not a speech stall counted as playback_error (#545).
    await until(() => warns.some((w) => w.msg.includes("listening tone not played")));
    expect(warns.filter((w) => w.msg.includes("playback stalled"))).toHaveLength(0);
    expect(warns.filter((w) => w.msg.includes("listening tone not played"))).toHaveLength(1);
    const metrics = await (
      await fetch(H().q.url + "/metrics", { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_say_tones_total{platform="discord",outcome="dropped"} 1');
    expect(metrics).toContain('quorum_say_delivery_failures_total{reason="playback_error"} 0');
    player().finish();
  });
});
