import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CALL_SPEAKER,
  CompanionAdapter,
  DEFAULT_HOST_NAME,
  isCompanionChannel,
} from "../src/companion/adapter.js";
import { FRAME_SAMPLES, rms, Segmenter, type VadDrop } from "../src/companion/segmenter.js";
import { loadConfig } from "../src/config.js";
import { QuorumError } from "../src/errors.js";
import type { TtsClient } from "../src/tts.js";
import type { Transcriber, TranscribeOptions } from "../src/transcribe.js";
import { silentLogger, type Logger } from "../src/log.js";
import { Metrics } from "../src/metrics.js";
import { Meeting, type QuorumEvent } from "../src/meeting.js";
import { FakeStt, FakeTts } from "./helpers/fakeDiscord.js";
import {
  openSse,
  startHarness,
  tempDir,
  TOKEN,
  until,
  writeSecret,
  type Harness,
} from "./helpers/harness.js";

const LOUD = 3000;
const SAMPLE_RATE = 16_000;
const MS_PER_S = 1000;

function samplesFor(ms: number): number {
  return (SAMPLE_RATE * ms) / MS_PER_S;
}

/** A square wave loud enough to count as speech. */
function tone(ms: number): Int16Array {
  const out = new Int16Array(samplesFor(ms));
  for (let i = 0; i < out.length; i++) out[i] = i % 2 === 0 ? LOUD : -LOUD;
  return out;
}

function silence(ms: number): Int16Array {
  return new Int16Array(samplesFor(ms));
}

function concat(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function bytes(pcm: Int16Array): Buffer {
  const buf = Buffer.alloc(pcm.length * 2);
  pcm.forEach((s, i) => buf.writeInt16LE(s, i * 2));
  return buf;
}

describe("Segmenter", () => {
  const opts = { silenceMs: 100, minSpeechMs: 60, maxSegmentMs: 1000, threshold: 500 };

  it("ignores silence and cuts an utterance at the following silence", () => {
    const seg = new Segmenter(opts);
    expect(seg.push(silence(200))).toEqual([]);
    const done = seg.push(concat(tone(300), silence(120)));
    expect(done).toHaveLength(1);
    expect(done[0]?.startMs).toBe(200);
    expect(done[0]?.endMs).toBe(200 + 300 + 100);
    expect(seg.flush()).toBeUndefined();
  });

  it("keeps partial frames across pushes", () => {
    const seg = new Segmenter(opts);
    const pcm = concat(tone(300), silence(120));
    const half = Math.floor(FRAME_SAMPLES / 2);
    const done = [...seg.push(pcm.slice(0, half)), ...seg.push(pcm.slice(half))];
    expect(done).toHaveLength(1);
    expect(done[0]?.startMs).toBe(0);
  });

  it("cuts a long utterance at maxSegmentMs and drops noise bursts", () => {
    const seg = new Segmenter(opts);
    const long = seg.push(tone(2100));
    expect(long).toHaveLength(2);
    expect(long[1]?.startMs).toBe(1000);
    expect(seg.flush()?.startMs).toBe(2000);
    expect(seg.push(concat(tone(40), silence(120)))).toEqual([]);
  });

  it("reports each utterance dropped as noise, with its speech and duration", () => {
    const drops: VadDrop[] = [];
    const seg = new Segmenter({ ...opts, onDrop: (d) => drops.push(d) });
    // Real speech closes as an utterance and reports nothing.
    expect(seg.push(concat(tone(300), silence(120)))).toHaveLength(1);
    expect(drops).toEqual([]);
    // A noise burst (40 ms of speech, under the 60 ms minimum) is dropped and reported.
    expect(seg.push(concat(tone(40), silence(120)))).toEqual([]);
    // The utterance held 2 speech frames and closed at the 100 ms silence: 7 frames in all.
    expect(drops).toEqual([{ durationMs: 140, speechMs: 40 }]);
    // An open burst the channel never finished is dropped by flush, and reported too.
    seg.push(tone(40));
    expect(seg.flush()).toBeUndefined();
    expect(drops).toEqual([
      { durationMs: 140, speechMs: 40 },
      { durationMs: 40, speechMs: 40 },
    ]);
  });

  it("shows the open utterance without closing it, and where its speech ended", () => {
    const seg = new Segmenter(opts);
    expect(seg.peek()).toBeUndefined();
    expect(seg.receivedMs).toBe(0);
    seg.push(silence(200));
    expect(seg.peek()).toBeUndefined();
    expect(seg.push(concat(tone(300), silence(40)))).toEqual([]);
    const open = seg.peek();
    expect(open).toMatchObject({
      startMs: 200,
      endMs: 540,
      speechEndMs: 500,
      speechMs: 300,
      trailingSilenceMs: 40,
    });
    expect(open?.samples).toHaveLength(samplesFor(340));
    expect(seg.receivedMs).toBe(540);
    // Peeking closed nothing: the same utterance is still open and ends as usual.
    expect(seg.peek()?.startMs).toBe(200);
    const done = seg.push(silence(60));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ startMs: 200, endMs: 600, speechEndMs: 500 });
    expect(seg.peek()).toBeUndefined();
    // More speech moves the speech end; a flush reports it too.
    seg.push(concat(tone(100), silence(40), tone(100)));
    expect(seg.peek()).toMatchObject({ startMs: 600, speechEndMs: 840, trailingSilenceMs: 0 });
    expect(seg.flush()).toMatchObject({ startMs: 600, endMs: 840, speechEndMs: 840 });
  });

  it("measures rms", () => {
    expect(rms(new Int16Array(0))).toBe(0);
    expect(rms(tone(20))).toBe(LOUD);
  });
});

describe("companion adapter without the platform plumbing", () => {
  it("knows its channels and refuses to start without a transcriber", async () => {
    expect(isCompanionChannel("call")).toBe(true);
    expect(isCompanionChannel("mic")).toBe(true);
    expect(isCompanionChannel("video")).toBe(false);
    expect(isCompanionChannel(null)).toBe(false);
    const a = new CompanionAdapter({
      config: loadConfig({}),
      log: silentLogger,
      transcriber: undefined,
    });
    const m = new Meeting({ platform: "companion", bufferSize: 10 });
    await expect(a.join(m, { displayName: "Betty", voice: false })).rejects.toMatchObject({
      code: "platform_unavailable",
    });
    await expect(a.refresh()).resolves.toBeUndefined();
    await a.close();
  });

  it("ends a live meeting it erases, so the shared stream sees a terminal state event", async () => {
    const a = new CompanionAdapter({
      config: loadConfig({}),
      log: silentLogger,
      transcriber: { transcribe: () => Promise.resolve("") } as unknown as Transcriber,
    });
    const m = new Meeting({ platform: "companion", bufferSize: 10 });
    await a.join(m, { displayName: "Betty", voice: false });
    const events: QuorumEvent[] = [];
    m.onEvent((e) => events.push(e));
    await a.erase(m);
    expect(m.terminal).toBe(true);
    expect(events).toEqual([
      { type: "state", meeting_id: m.id, state: "ended", reason: "deleted" },
    ]);
    // Terminal states stick: erasing again re-raises nothing.
    await a.erase(m);
    expect(events).toHaveLength(1);
    await a.close();
  });
});

describe("companion VAD drops", () => {
  const T0 = 50_000;
  /** The harness's segmenter settings: 100 ms silence, 60 ms minimum speech. */
  const NOISE_MS = 40;

  async function rig() {
    const clock = { ms: T0 };
    const lines: { level: "debug" | "warn"; msg: string; fields: Record<string, unknown> }[] = [];
    const log: Logger = {
      ...silentLogger,
      debug: (msg, fields) => lines.push({ level: "debug", msg, fields: { ...(fields ?? {}) } }),
      warn: (msg, fields) => lines.push({ level: "warn", msg, fields: { ...(fields ?? {}) } }),
    };
    const metrics = new Metrics();
    const adapter = new CompanionAdapter({
      config: loadConfig({
        QUORUM_COMPANION_SILENCE_MS: "100",
        QUORUM_COMPANION_MIN_SPEECH_MS: "60",
      }),
      log,
      metrics,
      transcriber: { transcribe: () => Promise.resolve("") } as unknown as Transcriber,
      now: () => clock.ms,
    });
    const meeting = new Meeting({ platform: "companion", bufferSize: 10 });
    await adapter.join(meeting, { displayName: "Betty", voice: false });
    return { adapter, meeting, clock, lines, metrics };
  }

  /** One noise burst per chunk: enough speech to open the gate, not enough to keep it. */
  function burst(seq: number): { seq: number; body: Buffer } {
    return { seq, body: bytes(concat(tone(NOISE_MS), silence(120))) };
  }

  it("counts each dropped utterance per channel and logs it at debug", async () => {
    const r = await rig();
    const b = burst(0);
    r.adapter.audio(r.meeting, "call", b.seq, b.body);
    expect(r.lines).toEqual([
      {
        level: "debug",
        msg: "companion: utterance dropped by the VAD noise gate",
        fields: { meeting_id: r.meeting.id, channel: "call", speech_ms: 40, duration_ms: 140 },
      },
    ]);
    expect(r.metrics.render()).toContain('quorum_companion_vad_dropped_total{channel="call"} 1');
    // Real speech on the other channel closes as an utterance: no drop, no line, no series.
    r.adapter.audio(r.meeting, "mic", 0, bytes(concat(tone(300), silence(120))));
    expect(r.lines).toHaveLength(1);
    expect(r.metrics.render()).not.toContain('quorum_companion_vad_dropped_total{channel="mic"');
  });

  it("summarizes a burst once per window, and only a rate reaches it", async () => {
    const r = await rig();
    // Nine drops in a window is the gate doing its job on noise: debug lines, no warn.
    for (let seq = 0; seq < 9; seq++) {
      const b = burst(seq);
      r.adapter.audio(r.meeting, "mic", b.seq, b.body);
    }
    expect(r.lines.filter((l) => l.level === "warn")).toEqual([]);
    const tenth = burst(9);
    r.adapter.audio(r.meeting, "mic", tenth.seq, tenth.body);
    expect(r.lines.filter((l) => l.level === "warn")).toEqual([
      {
        level: "warn",
        msg: "companion: VAD noise gate dropped many utterances; speech may be missing from the transcript",
        fields: {
          meeting_id: r.meeting.id,
          channel: "mic",
          drops: 10,
          speech_ms: 400,
          min_speech_ms: 60,
          vad_threshold: 500,
        },
      },
    ]);
    // The burst keeps going within the window: counted, but the summary is not repeated.
    const more = burst(10);
    r.adapter.audio(r.meeting, "mic", more.seq, more.body);
    expect(r.lines.filter((l) => l.level === "warn")).toHaveLength(1);
    // A window later, the drops that remain do not add up to the threshold any more.
    r.clock.ms += 60_001;
    const late = burst(11);
    r.adapter.audio(r.meeting, "mic", late.seq, late.body);
    expect(r.lines.filter((l) => l.level === "warn")).toHaveLength(1);
    expect(r.metrics.render()).toContain('quorum_companion_vad_dropped_total{channel="mic"} 12');
  });

  it("counts the utterance a flush discards when the meeting ends", async () => {
    const r = await rig();
    r.adapter.audio(r.meeting, "mic", 0, bytes(tone(NOISE_MS)));
    await r.adapter.leave(r.meeting);
    expect(r.metrics.render()).toContain('quorum_companion_vad_dropped_total{channel="mic"} 1');
  });
});

describe("companion listening tone", () => {
  const CONNECTED_MS = 5000;
  const TTL_MS = 4000;
  const T0 = 50_000;

  async function rig() {
    const clock = { ms: T0 };
    const warns: Record<string, unknown>[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, ...(fields ?? {}) }),
    };
    const metrics = new Metrics();
    const adapter = new CompanionAdapter({
      config: loadConfig({
        QUORUM_COMPANION_CONNECTED_MS: String(CONNECTED_MS),
        QUORUM_COMPANION_TONE_TTL_MS: String(TTL_MS),
      }),
      log,
      metrics,
      transcriber: { transcribe: () => Promise.resolve("") } as unknown as Transcriber,
      now: () => clock.ms,
    });
    const meeting = new Meeting({ platform: "companion", bufferSize: 10 });
    await adapter.join(meeting, { displayName: "Betty", voice: false });
    const counted = (outcome: "played" | "dropped"): number =>
      Number(
        new RegExp(
          `quorum_say_tones_total\\{platform="companion",outcome="${outcome}"\\} (\\d+)`,
        ).exec(metrics.render())?.[1] ?? 0,
      );
    return { adapter, meeting, clock, warns, counted };
  }

  it("counts each tone once, played when fetched and dropped when it cannot be", async () => {
    const r = await rig();
    // Nobody is fetching.
    await r.adapter.tone(r.meeting);
    expect(r.counted("dropped")).toBe(1);
    r.adapter.outbox(r.meeting, 0);
    await r.adapter.tone(r.meeting);
    // One already waits: deliberately skipped, not a drop.
    await r.adapter.tone(r.meeting);
    r.adapter.outbox(r.meeting, 0);
    r.adapter.outbox(r.meeting, 0);
    expect([r.counted("played"), r.counted("dropped")]).toEqual([1, 1]);
    // Asked for, then fetched too late.
    await r.adapter.tone(r.meeting);
    r.clock.ms += TTL_MS + 1;
    r.adapter.outbox(r.meeting, 0);
    r.adapter.outbox(r.meeting, 0);
    expect([r.counted("played"), r.counted("dropped")]).toEqual([1, 2]);
    // Asked for, expired, and never fetched: the end of the meeting counts it.
    await r.adapter.tone(r.meeting);
    r.clock.ms += TTL_MS + 1;
    await r.adapter.leave(r.meeting);
    expect([r.counted("played"), r.counted("dropped")]).toEqual([1, 3]);
  });

  it("warns about dropped tones at most once a minute, with how many were dropped", async () => {
    const r = await rig();
    for (let i = 0; i < 3; i++) await r.adapter.tone(r.meeting);
    r.clock.ms += 60_000;
    await r.adapter.tone(r.meeting);
    expect(r.warns).toEqual([
      expect.objectContaining({
        msg: "companion: listening tone not played",
        meeting_id: r.meeting.id,
        dropped: 1,
      }),
      expect.objectContaining({ dropped: 3 }),
    ]);
  });

  it("is dropped until the companion is fetching its outbox, then delivered once", async () => {
    const r = await rig();
    // No fetch yet: nobody would hear it.
    expect(await r.adapter.tone(r.meeting)).toBe(false);
    expect(r.adapter.outbox(r.meeting, 0)).toEqual({
      lines: [],
      next_seq: 0,
      first_seq: 1,
      tone: false,
    });
    r.clock.ms += 1000;
    expect(await r.adapter.tone(r.meeting)).toBe(true);
    // A second tone while the first waits to be fetched is dropped: one chime.
    expect(await r.adapter.tone(r.meeting)).toBe(false);
    r.clock.ms += 1000;
    expect(r.adapter.outbox(r.meeting, 0).tone).toBe(true);
    expect(r.adapter.outbox(r.meeting, 0).tone).toBe(false);
    // Fetched, so the next one plays again.
    expect(await r.adapter.tone(r.meeting)).toBe(true);
    expect(r.adapter.outbox(r.meeting, 0).tone).toBe(true);
  });

  it("is dropped once the companion stopped fetching, and expires when nobody fetches it", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    r.clock.ms += CONNECTED_MS + 1;
    expect(await r.adapter.tone(r.meeting)).toBe(false);
    r.adapter.outbox(r.meeting, 0);
    expect(await r.adapter.tone(r.meeting)).toBe(true);
    // Still connected, and the unfetched tone expired: it does not block the next one.
    r.clock.ms += TTL_MS + 1;
    expect(await r.adapter.tone(r.meeting)).toBe(true);
    // Fetched too late: a stale chime never plays.
    r.clock.ms += TTL_MS + 1;
    expect(r.adapter.outbox(r.meeting, 0).tone).toBe(false);
  });

  it("never plays for a meeting that left and never throws", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    await r.adapter.leave(r.meeting);
    expect(await r.adapter.tone(r.meeting)).toBe(false);
    const other = new Meeting({ platform: "companion", bufferSize: 10 });
    expect(await r.adapter.tone(other)).toBe(false);
  });
});

describe("companion staleness watchdog", () => {
  const WATCHDOG_S = 4; // the window; the watchdog ticks at half of it
  const WINDOW_MS = WATCHDOG_S * MS_PER_S;
  const T0 = 50_000;

  async function rig(env: Record<string, string> = {}) {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const warns: { msg: string; fields: Record<string, unknown> }[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, fields: { ...(fields ?? {}) } }),
    };
    const metrics = new Metrics();
    const adapter = new CompanionAdapter({
      config: loadConfig({
        QUORUM_COMPANION_WATCHDOG_S: String(WATCHDOG_S),
        ...env,
      }),
      log,
      metrics,
      transcriber: { transcribe: () => Promise.resolve("") } as unknown as Transcriber,
    });
    const meeting = new Meeting({ platform: "companion", bufferSize: 10 });
    await adapter.join(meeting, { displayName: "Betty", voice: false });
    return { adapter, meeting, warns, metrics };
  }

  afterEach(() => void vi.useRealTimers());

  it("fails a meeting whose companion stopped fetching mid-meeting", async () => {
    const r = await rig();
    // The companion fetched once, then the window closed: no fetch, no event, nothing.
    r.adapter.outbox(r.meeting, 0);
    vi.advanceTimersByTime(WINDOW_MS - 1);
    expect(r.meeting.state).toBe("live"); // the whole window has not passed without a fetch
    vi.advanceTimersByTime(1);
    expect(r.meeting.state).toBe("failed");
    expect(r.meeting.reason).toBe("companion_lost");
    expect(r.warns).toEqual([
      {
        msg: "companion: meeting failed, the companion window stopped fetching",
        fields: { meeting_id: r.meeting.id, window_s: WATCHDOG_S, fetched: true },
      },
    ]);
    expect(r.metrics.render()).toContain("quorum_companion_watchdog_fires_total 1");
    // The meeting is over for the companion too: its next fetch is refused.
    expect(() => r.adapter.outbox(r.meeting, 0)).toThrow(QuorumError);
  });

  it("keeps a meeting live while the companion keeps fetching, however quiet the room", async () => {
    const r = await rig();
    // Three windows pass with a fetch inside each: silence is never a failure, fetches are the
    // signal, so a quiet room with a live window stays live.
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(WINDOW_MS / 2);
      r.adapter.outbox(r.meeting, 0);
      vi.advanceTimersByTime(WINDOW_MS / 2);
      r.adapter.outbox(r.meeting, 0);
    }
    expect(r.meeting.state).toBe("live");
    expect(r.warns).toEqual([]);
    expect(r.metrics.render()).not.toMatch(/^quorum_companion_watchdog_fires_total /m);
  });

  it("fails a companion that never fetched at all only on the longer fuse", async () => {
    const r = await rig();
    // The page was never opened after the join: the same signal, but a slow start is plausible.
    vi.advanceTimersByTime(WINDOW_MS);
    expect(r.meeting.state).toBe("live");
    vi.advanceTimersByTime(WINDOW_MS - 1);
    expect(r.meeting.state).toBe("live"); // twice the window has not passed yet
    vi.advanceTimersByTime(1);
    expect(r.meeting.state).toBe("failed");
    expect(r.meeting.reason).toBe("companion_lost");
    expect(r.warns).toEqual([
      {
        msg: "companion: meeting failed, the companion window stopped fetching",
        fields: { meeting_id: r.meeting.id, window_s: WATCHDOG_S, fetched: false },
      },
    ]);
  });

  it("does nothing when the watchdog is off (QUORUM_COMPANION_WATCHDOG_S=0)", async () => {
    const r = await rig({ QUORUM_COMPANION_WATCHDOG_S: "0" });
    r.adapter.outbox(r.meeting, 0);
    vi.advanceTimersByTime(60 * WINDOW_MS);
    expect(r.meeting.state).toBe("live");
    expect(r.warns).toEqual([]);
  });

  it("clears the watchdog when the meeting is left, erased or the adapter closes", async () => {
    const left = await rig();
    left.adapter.outbox(left.meeting, 0);
    await left.adapter.leave(left.meeting);
    vi.advanceTimersByTime(10 * WINDOW_MS);
    expect(left.meeting.state).toBe("ended");
    expect(left.meeting.reason).toBe("left");
    expect(left.warns).toEqual([]);

    const erased = await rig();
    erased.adapter.outbox(erased.meeting, 0);
    await erased.adapter.erase(erased.meeting);
    vi.advanceTimersByTime(10 * WINDOW_MS);
    expect(erased.meeting.state).toBe("ended");
    expect(erased.meeting.reason).toBe("deleted");
    expect(erased.warns).toEqual([]);

    const closed = await rig();
    closed.adapter.outbox(closed.meeting, 0);
    await closed.adapter.close();
    vi.advanceTimersByTime(10 * WINDOW_MS);
    // close() ends no meeting; the timer is simply gone, so the meeting is never failed by it.
    expect(closed.meeting.state).toBe("live");
    expect(closed.warns).toEqual([]);
  });

  it("clears the watchdog of a live record a later join replaced, and of a meeting that ended", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    vi.advanceTimersByTime(1000);
    // A second join of the same meeting replaces the live record: the old record's watchdog
    // retires with it instead of failing the meeting the new record serves.
    await r.adapter.join(r.meeting, { displayName: "Betty", voice: false });
    vi.advanceTimersByTime(2 * WINDOW_MS - 1);
    expect(r.meeting.state).toBe("live");
    // The new record never fetched: its own fuse, not the old record's, ends the meeting.
    vi.advanceTimersByTime(1);
    expect(r.meeting.state).toBe("failed");
    expect(r.meeting.reason).toBe("companion_lost");

    const ended = await rig();
    ended.adapter.outbox(ended.meeting, 0);
    ended.meeting.setState("ended", "left");
    vi.advanceTimersByTime(10 * WINDOW_MS);
    expect(ended.meeting.state).toBe("ended");
    expect(ended.warns).toEqual([]);
  });
});

describe("companion chat outbox", () => {
  const T0 = 50_000;
  const MAX = 2;

  async function rig() {
    const clock = { ms: T0 };
    const warns: Record<string, unknown>[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, ...(fields ?? {}) }),
    };
    const metrics = new Metrics();
    const adapter = new CompanionAdapter({
      config: loadConfig({ QUORUM_COMPANION_OUTBOX_MAX: String(MAX) }),
      log,
      metrics,
      transcriber: { transcribe: () => Promise.resolve("") } as unknown as Transcriber,
      now: () => clock.ms,
    });
    const meeting = new Meeting({ platform: "companion", bufferSize: 10 });
    await adapter.join(meeting, { displayName: "Betty", voice: false });
    return { adapter, meeting, clock, warns, metrics };
  }

  it("warns once per burst, counts every evicted line, and shows the gap to an old cursor", async () => {
    const r = await rig();
    // Up to the limit nothing is evicted: no warn, no counter, the oldest seq is the first.
    await r.adapter.chat(r.meeting, "one");
    await r.adapter.chat(r.meeting, "two");
    expect(r.warns).toEqual([]);
    expect(r.adapter.outbox(r.meeting, 0)).toMatchObject({ first_seq: 1, next_seq: 2 });
    expect(r.metrics.render()).not.toMatch(/^quorum_companion_outbox_lines_evicted_total /m);
    // Line 3 evicts line 1: one warn for the burst, the counter sees the line.
    await r.adapter.chat(r.meeting, "three");
    expect(r.warns).toEqual([
      {
        msg: "companion: chat outbox full; evicting oldest lines",
        evicted_from_seq: 1,
        evicted_to_seq: 1,
        evicted: 1,
        kept: MAX,
      },
    ]);
    // A window holding cursor 0 sees lines 2 and 3 and can tell line 1 is gone: first_seq is 2.
    expect(r.adapter.outbox(r.meeting, 0)).toMatchObject({
      lines: [{ seq: 2 }, { seq: 3 }],
      first_seq: 2,
      next_seq: 3,
    });
    // Line 4 evicts line 2 within the warn window: counted, but the burst stays one warn.
    await r.adapter.chat(r.meeting, "four");
    expect(r.warns).toHaveLength(1);
    // Past the warn window the next eviction warns again, naming what was evicted since.
    r.clock.ms += 60_001;
    await r.adapter.chat(r.meeting, "five");
    expect(r.warns).toHaveLength(2);
    expect(r.warns[1]).toEqual({
      msg: "companion: chat outbox full; evicting oldest lines",
      evicted_from_seq: 2,
      evicted_to_seq: 3,
      evicted: 2,
      kept: MAX,
    });
    expect(r.metrics.render()).toContain("quorum_companion_outbox_lines_evicted_total 3");
    // A window that stopped polling at cursor 0 resumes: the gap names the three lost lines.
    expect(r.adapter.outbox(r.meeting, 0)).toMatchObject({
      lines: [{ seq: 4 }, { seq: 5 }],
      first_seq: 4,
      next_seq: 5,
    });
  });

  it("counts a run of evictions in one warn once the window passes", async () => {
    const r = await rig();
    for (let i = 0; i < 5; i++) {
      await r.adapter.chat(r.meeting, `line ${i + 1}`);
    }
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]).toEqual({
      msg: "companion: chat outbox full; evicting oldest lines",
      evicted_from_seq: 1,
      evicted_to_seq: 1,
      evicted: 1,
      kept: MAX,
    });
    expect(r.metrics.render()).toContain("quorum_companion_outbox_lines_evicted_total 3");
    r.clock.ms += 60_001;
    await r.adapter.chat(r.meeting, "line 6");
    expect(r.warns).toHaveLength(2);
    expect(r.warns[1]).toMatchObject({ evicted_from_seq: 2, evicted_to_seq: 4, evicted: 3 });
    expect(r.metrics.render()).toContain("quorum_companion_outbox_lines_evicted_total 4");
  });
});

describe("companion spoken replies", () => {
  const CONNECTED_MS = 200;
  const SAY_TIMEOUT_MS = 300;
  const CLIP_SAMPLES = 2400; // 100 ms at 24 kHz
  const WAV_SAMPLE_RATE_OFFSET = 24;

  async function rig(
    opts: {
      speechAllowed?: boolean;
      tts?: boolean;
      hold?: boolean;
      env?: Record<string, string>;
    } = {},
  ) {
    const synthesized: string[] = [];
    // With hold, each synthesis waits until the test calls release().
    const held: (() => void)[] = [];
    const release = (): void => {
      for (const go of held.splice(0)) go();
    };
    const tts = {
      synthesize: (text: string) => {
        synthesized.push(text);
        const pcm = Buffer.alloc(CLIP_SAMPLES * 2);
        if (!opts.hold) return Promise.resolve(pcm);
        return new Promise<Buffer>((res) => {
          held.push(() => res(pcm));
        });
      },
    } as unknown as TtsClient;
    const adapter = new CompanionAdapter({
      config: loadConfig({
        QUORUM_COMPANION_CONNECTED_MS: String(CONNECTED_MS),
        QUORUM_SAY_CONFIRM_TIMEOUT_MS: String(SAY_TIMEOUT_MS),
        ...opts.env,
      }),
      log: silentLogger,
      transcriber: { transcribe: () => Promise.resolve("") } as unknown as Transcriber,
      tts: opts.tts === false ? undefined : tts,
      // A fixed clock: once the companion fetched its outbox it stays connected.
      now: () => 50_000,
    });
    const meeting = new Meeting({ platform: "companion", bufferSize: 10 });
    await adapter.join(meeting, {
      displayName: "Betty",
      voice: false,
      ...(opts.speechAllowed === false ? {} : { speechAllowed: true }),
    });
    return { adapter, meeting, synthesized, release };
  }

  /** Fetches the outbox until it carries a clip (synthesis runs in the background). */
  async function nextClip(r: Awaited<ReturnType<typeof rig>>) {
    for (let i = 0; i < 100; i++) {
      const out = r.adapter.outbox(r.meeting, 0);
      if (out.speech) return out.speech;
      await new Promise((res) => setTimeout(res, 5));
    }
    throw new Error("no clip in the outbox");
  }

  it("answers platform_unavailable without speech_allowed or without a TTS service", async () => {
    const r = await rig({ speechAllowed: false });
    r.adapter.outbox(r.meeting, 0);
    await expect(r.adapter.say(r.meeting, "hi")).rejects.toMatchObject({
      code: "platform_unavailable",
    });
    expect(r.synthesized).toEqual([]);
    expect(r.adapter.outbox(r.meeting, 0)).toEqual({
      lines: [],
      next_seq: 0,
      first_seq: 1,
      tone: false,
    });
    const noTts = await rig({ tts: false });
    noTts.adapter.outbox(noTts.meeting, 0);
    await expect(noTts.adapter.say(noTts.meeting, "hi")).rejects.toMatchObject({
      code: "platform_unavailable",
    });
  });

  it("hands the clip over through the outbox and settles once the companion reports it played", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    const first = r.adapter.say(r.meeting, "Hello there.");
    const second = r.adapter.say(r.meeting, "Second line.");
    const clip = await nextClip(r);
    expect(clip).toMatchObject({ id: 1, text: "Hello there.", duration_ms: 100 });
    const wav = Buffer.from(clip.audio, "base64");
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.readUInt32LE(WAV_SAMPLE_RATE_OFFSET)).toBe(24_000);
    // Fetching delivers the clip once; no tone while a line is in progress.
    expect(r.adapter.outbox(r.meeting, 0).speech).toBeUndefined();
    expect(await r.adapter.tone(r.meeting)).toBe(false);
    // The next line waits for this one: it is not synthesized yet.
    expect(r.synthesized).toEqual(["Hello there."]);
    expect(r.adapter.speechReport(r.meeting, 2, "played")).toBe(false);
    expect(r.adapter.speechReport(r.meeting, 1, "played")).toBe(true);
    const out = await first;
    expect(out.durationMs).toBe(100);
    expect(typeof out.synthMs).toBe("number");
    expect(r.adapter.speechReport(r.meeting, 1, "played")).toBe(false);
    const next = await nextClip(r);
    expect(next).toMatchObject({ id: 2, text: "Second line." });
    expect(r.adapter.speechReport(r.meeting, 2, "played")).toBe(true);
    await expect(second).resolves.toMatchObject({ durationMs: 100 });
  });

  it("barge-in stops the line in progress when the host starts talking, and only on mic", async () => {
    const r = await rig({
      env: { QUORUM_BARGE_IN: "true", QUORUM_COMPANION_MIN_SPEECH_MS: "200" },
    });
    r.adapter.outbox(r.meeting, 0);
    const line = r.adapter.say(r.meeting, "A long answer that gets interrupted.");
    const clip = await nextClip(r);
    expect(clip.id).toBe(1);
    // Echo on the call channel (Betty's own voice) must not cut her off.
    r.adapter.audio(r.meeting, "call", 0, bytes(tone(400)));
    await new Promise((res) => setTimeout(res, 20));
    expect(r.adapter.outbox(r.meeting, 0).cancel_speech).toBeUndefined();
    // The host starting to talk on the mic does.
    r.adapter.audio(r.meeting, "mic", 0, bytes(tone(400)));
    await expect(line).resolves.toMatchObject({ cancelled: true });
    expect(r.adapter.outbox(r.meeting, 0)).toMatchObject({ cancel_speech: 1 });
    // Delivered once, like the tone.
    expect(r.adapter.outbox(r.meeting, 0).cancel_speech).toBeUndefined();
    // The cancelled clip is no longer in progress, and a later line still plays.
    expect(r.adapter.speechReport(r.meeting, 1, "played")).toBe(false);
    const next = r.adapter.say(r.meeting, "After the interruption.");
    const nextClipOut = await nextClip(r);
    expect(nextClipOut).toMatchObject({ id: 2, text: "After the interruption." });
    expect(r.adapter.speechReport(r.meeting, 2, "played")).toBe(true);
    await expect(next).resolves.toMatchObject({ durationMs: 100 });
  });

  it("does not barge in when QUORUM_BARGE_IN is unset", async () => {
    const r = await rig({ env: { QUORUM_COMPANION_MIN_SPEECH_MS: "200" } });
    r.adapter.outbox(r.meeting, 0);
    const line = r.adapter.say(r.meeting, "This one plays to the end.");
    const clip = await nextClip(r);
    r.adapter.audio(r.meeting, "mic", 0, bytes(tone(400)));
    await new Promise((res) => setTimeout(res, 20));
    expect(r.adapter.outbox(r.meeting, 0).cancel_speech).toBeUndefined();
    expect(r.adapter.speechReport(r.meeting, clip.id, "played")).toBe(true);
    await expect(line).resolves.toMatchObject({ durationMs: 100 });
  });

  it("answers an error when the clip is not played in time or the companion reports it failed", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    const unplayed = expect(r.adapter.say(r.meeting, "nobody plays this")).rejects.toMatchObject({
      code: "upstream_error",
    });
    await nextClip(r);
    await unplayed;
    const failed = expect(r.adapter.say(r.meeting, "muted")).rejects.toMatchObject({
      code: "platform_unavailable",
      message: "the line was not spoken: mic_muted",
    });
    const clip = await nextClip(r);
    expect(r.adapter.speechReport(r.meeting, clip.id, "failed", "mic_muted")).toBe(true);
    await failed;
  });

  it("answers platform_unavailable when the companion is not fetching its outbox", async () => {
    const r = await rig();
    // Never fetched: nobody would hear the line, so nothing is synthesized.
    await expect(r.adapter.say(r.meeting, "hi")).rejects.toMatchObject({
      code: "platform_unavailable",
    });
    expect(r.synthesized).toEqual([]);
    // Connected, but the clip is never fetched.
    r.adapter.outbox(r.meeting, 0);
    const started = Date.now();
    await expect(r.adapter.say(r.meeting, "hi")).rejects.toMatchObject({
      code: "platform_unavailable",
    });
    expect(Date.now() - started).toBeLessThan(SAY_TIMEOUT_MS);
  });

  it("barge-in stops the fetched clip through the outbox and cancels the says queued behind it", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    // Nothing being said: nothing to cancel, and the outbox carries no cancel.
    expect(await r.adapter.cancelSpeech(r.meeting)).toBe(0);
    const playing = r.adapter.say(r.meeting, "A long answer.");
    const queued = r.adapter.say(r.meeting, "More of it.");
    const streamed = r.adapter.say(r.meeting, "And more.", { confirm: false });
    const clip = await nextClip(r);
    expect(await r.adapter.cancelSpeech(r.meeting)).toBe(3);
    // The say settles at once with a cancelled outcome, not an error and not the full length.
    const out = await playing;
    expect(out.cancelled).toBe(true);
    expect(out.durationMs).toBeUndefined();
    await expect(queued).resolves.toEqual({ cancelled: true });
    await expect(streamed).resolves.toEqual({ cancelled: true });
    // The companion is told once to stop that clip; the lines behind it were never synthesized.
    expect(r.adapter.outbox(r.meeting, 0)).toEqual({
      lines: [],
      next_seq: 0,
      first_seq: 1,
      tone: false,
      cancel_speech: clip.id,
    });
    expect(r.adapter.outbox(r.meeting, 0).cancel_speech).toBeUndefined();
    expect(r.synthesized).toEqual(["A long answer."]);
    // A late report for the stopped clip is not the clip in progress.
    expect(r.adapter.speechReport(r.meeting, clip.id, "played")).toBe(false);
    expect(await r.adapter.cancelSpeech(r.meeting)).toBe(0);
    // Normal playback resumes for the next say.
    const next = r.adapter.say(r.meeting, "Go ahead.");
    const again = await nextClip(r);
    expect(again).toMatchObject({ id: clip.id + 1, text: "Go ahead." });
    expect(r.adapter.speechReport(r.meeting, again.id, "played")).toBe(true);
    const done = await next;
    expect(done).toMatchObject({ durationMs: 100 });
    expect(done.cancelled).toBeUndefined();
  });

  it("barge-in withdraws a clip the companion has not fetched yet, with no cancel to send", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    const saying = r.adapter.say(r.meeting, "Not fetched yet.");
    await until(() => r.synthesized.length === 1);
    await new Promise((res) => setImmediate(res));
    expect(await r.adapter.cancelSpeech(r.meeting)).toBe(1);
    await expect(saying).resolves.toMatchObject({ cancelled: true });
    const out = r.adapter.outbox(r.meeting, 0);
    expect(out.speech).toBeUndefined();
    expect(out.cancel_speech).toBeUndefined();
  });

  it("barge-in during synthesis never hands the clip over", async () => {
    const r = await rig({ hold: true });
    r.adapter.outbox(r.meeting, 0);
    const saying = r.adapter.say(r.meeting, "Being synthesized.");
    await until(() => r.synthesized.length === 1);
    expect(await r.adapter.cancelSpeech(r.meeting)).toBe(1);
    r.release();
    const out = await saying;
    expect(out).toMatchObject({ cancelled: true });
    expect(typeof out.synthMs).toBe("number");
    const box = r.adapter.outbox(r.meeting, 0);
    expect(box.speech).toBeUndefined();
    expect(box.cancel_speech).toBeUndefined();
  });

  it("barge-in cancels nothing for a meeting that is not live", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    await r.adapter.leave(r.meeting);
    expect(await r.adapter.cancelSpeech(r.meeting)).toBe(0);
  });

  it("settles lines in progress as not_live when the meeting goes away", async () => {
    const r = await rig();
    r.adapter.outbox(r.meeting, 0);
    const first = expect(r.adapter.say(r.meeting, "one")).rejects.toMatchObject({
      code: "not_live",
    });
    const queued = expect(r.adapter.say(r.meeting, "two")).rejects.toMatchObject({
      code: "not_live",
    });
    await nextClip(r);
    await r.adapter.leave(r.meeting);
    await first;
    await queued;
    expect(() => r.adapter.speechReport(r.meeting, 1, "played")).toThrow();
    const erased = await rig();
    erased.adapter.outbox(erased.meeting, 0);
    const gone = expect(erased.adapter.say(erased.meeting, "one")).rejects.toMatchObject({
      code: "not_live",
    });
    await nextClip(erased);
    await erased.adapter.erase(erased.meeting);
    await gone;
    const closed = await rig();
    closed.adapter.outbox(closed.meeting, 0);
    const shut = expect(closed.adapter.say(closed.meeting, "one")).rejects.toMatchObject({
      code: "not_live",
    });
    await nextClip(closed);
    await closed.adapter.close();
    await shut;
  });
});

describe("companion early transcription", () => {
  const SILENCE_MS = 500;
  const EARLY_MS = 150;
  const WAV_HEADER_BYTES = 44;
  const T0 = 10_000;

  interface SttCall {
    wav: Buffer;
    opts: TranscribeOptions | undefined;
    resolve(text: string): void;
    reject(err: Error): void;
  }

  function rig(env: Record<string, string> = {}) {
    const calls: SttCall[] = [];
    const transcriber = {
      transcribe: (wav: Buffer, opts?: TranscribeOptions) =>
        new Promise<string>((resolve, reject) => {
          calls.push({ wav, opts, resolve, reject });
        }),
    } as unknown as Transcriber;
    const timings: Record<string, unknown>[] = [];
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      ...silentLogger,
      info: (msg, fields) => {
        if (msg === "companion: segment timing") timings.push(fields ?? {});
      },
      warn: (msg, fields) => {
        warns.push({ msg, fields });
      },
    };
    const clock = { ms: T0 };
    const metrics = new Metrics();
    const adapter = new CompanionAdapter({
      config: loadConfig({
        QUORUM_COMPANION_SILENCE_MS: String(SILENCE_MS),
        QUORUM_COMPANION_EARLY_MS: String(EARLY_MS),
        ...env,
      }),
      log,
      metrics,
      transcriber,
      now: () => clock.ms,
    });
    const meeting = new Meeting({
      platform: "companion",
      bufferSize: 10,
      displayName: "Betty Bee",
    });
    const segments: Extract<QuorumEvent, { type: "segment" }>[] = [];
    meeting.onEvent((e) => {
      if (e.type === "segment") segments.push(e);
    });
    let seq = 0;
    const send = (pcm: Int16Array): void => {
      adapter.audio(meeting, "call", seq++, bytes(pcm));
    };
    return { adapter, meeting, calls, timings, warns, clock, segments, send, metrics };
  }

  /** Lets settled promises run their reactions. */
  const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

  function call(calls: SttCall[], i: number): SttCall {
    const c = calls[i];
    if (!c) throw new Error(`no transcription request ${i}`);
    return c;
  }

  function wavMs(wav: Buffer): number {
    return ((wav.length - WAV_HEADER_BYTES) / 2 / SAMPLE_RATE) * MS_PER_S;
  }

  it("drops utterances beyond the backlog cap and counts them", async () => {
    const r = rig({ QUORUM_COMPANION_TRANSCRIBE_BACKLOG_MAX: "1", QUORUM_COMPANION_EARLY_MS: "0" });
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    for (let i = 0; i < 3; i++) {
      r.send(concat(tone(600), silence(SILENCE_MS + 100)));
    }
    await tick();
    expect(r.calls).toHaveLength(1);
    expect(r.warns.filter((w) => w.msg.includes("backlog full"))).toHaveLength(2);
    expect(r.metrics.render()).toContain(
      'quorum_transcript_segments_dropped_total{adapter="companion"} 2',
    );
  });

  it("stops waiting for transcription at the leave drain deadline and ends the meeting", async () => {
    const r = rig({ QUORUM_LEAVE_DRAIN_TIMEOUT_MS: "50", QUORUM_COMPANION_EARLY_MS: "0" });
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    for (let i = 0; i < 3; i++) {
      r.send(concat(tone(600), silence(SILENCE_MS + 100)));
    }
    await tick();
    await r.adapter.leave(r.meeting);
    expect(r.meeting.state).toBe("ended");
    const warn = r.warns.find((w) => w.msg.includes("leave did not wait"));
    expect(warn?.fields).toMatchObject({ meeting_id: r.meeting.id, dropped: 3 });
    expect(r.calls).toHaveLength(1);
  });

  it("asks once, publishes a draft, and reuses the answer as the final when the silence completes", async () => {
    const r = rig();
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    r.send(concat(tone(400), silence(200)));
    expect(r.calls).toHaveLength(1);
    // One try, and the clip is padded with silence to the length the ended utterance will have.
    expect(call(r.calls, 0).opts).toEqual({ hints: ["Betty", "Betty Bee"], maxAttempts: 1 });
    expect(wavMs(call(r.calls, 0).wav)).toBe(400 + SILENCE_MS);
    // More silence short of the end asks nothing new.
    r.clock.ms = T0 + 120;
    call(r.calls, 0).resolve("hello there");
    await tick();
    expect(r.segments).toMatchObject([{ text: "hello there", final: false, start: 0 }]);
    expect(r.timings).toEqual([]);

    r.clock.ms = T0 + 500;
    r.send(silence(400));
    await tick();
    expect(r.calls).toHaveLength(1);
    expect(r.segments).toMatchObject([
      { text: "hello there", final: false, start: 0, speaker: CALL_SPEAKER },
      { text: "hello there", final: true, start: 0, end: 0.9, speaker: CALL_SPEAKER },
    ]);
    // Audio time zero is T0 - 600 ms; the last speech sample is at 400 ms, so it was spoken at
    // T0 - 200, arrived at T0, the end was known at T0 + 500 and the answer took 120 ms.
    expect(r.timings).toEqual([
      {
        seq: 2,
        channel: "call",
        clip_ms: 900,
        capture_ms: 200,
        endpoint_ms: 500,
        stt_ms: 120,
        total_ms: 700,
        early: true,
      },
    ]);
    expect(r.meeting.readSegments().segments.map((s) => s.text)).toEqual(["hello there"]);
  });

  it("drops the early answer when the speaker carries on and transcribes the whole utterance", async () => {
    const r = rig();
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    r.send(concat(tone(400), silence(200)));
    call(r.calls, 0).resolve("hello");
    await tick();
    expect(r.segments).toMatchObject([{ text: "hello", final: false }]);
    r.clock.ms = T0 + 1000;
    r.send(concat(tone(400), silence(600)));
    await tick();
    expect(r.calls).toHaveLength(2);
    // The whole utterance, with the service's usual retries.
    expect(call(r.calls, 1).opts).toEqual({ hints: ["Betty", "Betty Bee"] });
    expect(wavMs(call(r.calls, 1).wav)).toBe(1000 + SILENCE_MS);
    r.clock.ms = T0 + 1300;
    call(r.calls, 1).resolve("hello again friend");
    await tick();
    expect(r.segments).toMatchObject([
      { text: "hello", final: false, start: 0 },
      { text: "hello again friend", final: true, start: 0, end: 1.5 },
    ]);
    expect(r.timings).toMatchObject([{ clip_ms: 1500, stt_ms: 300, early: false }]);
  });

  it("publishes no draft for an early answer that arrives after more speech", async () => {
    const r = rig();
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    r.send(concat(tone(400), silence(200)));
    r.send(concat(tone(200), silence(100)));
    // The pause after the new speech is still short of QUORUM_COMPANION_EARLY_MS.
    expect(r.calls).toHaveLength(1);
    call(r.calls, 0).resolve("stale words");
    await tick();
    expect(r.segments).toEqual([]);
    r.send(silence(100));
    expect(r.calls).toHaveLength(2);
    r.send(silence(100));
    // Still the same speech end: not asked a third time.
    expect(r.calls).toHaveLength(2);
    call(r.calls, 1).resolve("the whole thought");
    await tick();
    r.send(silence(200));
    await tick();
    expect(r.calls).toHaveLength(2);
    expect(r.segments.map((s) => [s.text, s.final])).toEqual([
      ["the whole thought", false],
      ["the whole thought", true],
    ]);
  });

  it("never publishes a draft after its final: an answer that arrives once the utterance ended is the final only", async () => {
    const r = rig();
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    r.send(concat(tone(400), silence(200)));
    r.clock.ms = T0 + 500;
    r.send(silence(400));
    await tick();
    expect(r.segments).toEqual([]);
    r.clock.ms = T0 + 650;
    call(r.calls, 0).resolve("late but whole");
    await tick();
    expect(r.calls).toHaveLength(1);
    expect(r.segments.map((s) => [s.text, s.final])).toEqual([["late but whole", true]]);
    expect(r.timings).toMatchObject([{ stt_ms: 650, total_ms: 850, early: true }]);
  });

  it("falls back to the normal request when the early one fails", async () => {
    const r = rig();
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    r.send(concat(tone(400), silence(200)));
    call(r.calls, 0).reject(new Error("busy"));
    await tick();
    expect(r.segments).toEqual([]);
    r.clock.ms = T0 + 500;
    r.send(silence(400));
    await tick();
    expect(r.calls).toHaveLength(2);
    expect(call(r.calls, 1).opts).toEqual({ hints: ["Betty", "Betty Bee"] });
    r.clock.ms = T0 + 900;
    call(r.calls, 1).resolve("second ask");
    await tick();
    expect(r.segments.map((s) => [s.text, s.final])).toEqual([["second ask", true]]);
    expect(r.timings).toMatchObject([{ stt_ms: 400, endpoint_ms: 500, early: false }]);
    expect(r.warns).toEqual([]);
  });

  it("names the meeting when a failed transcription drops the segment", async () => {
    const r = rig({ QUORUM_COMPANION_EARLY_MS: "0" });
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    r.send(concat(tone(400), silence(200)));
    r.send(silence(400));
    await tick();
    expect(r.calls).toHaveLength(1);
    call(r.calls, 0).reject(new Error("down"));
    await tick();
    expect(r.warns).toEqual([
      {
        msg: "companion: transcription failed; segment dropped",
        fields: { meeting_id: r.meeting.id, error: "Error: down" },
      },
    ]);
    expect(r.segments).toEqual([]);
  });

  it("keeps the old behaviour with QUORUM_COMPANION_EARLY_MS=0, and logs no timing for an empty answer", async () => {
    const r = rig({ QUORUM_COMPANION_EARLY_MS: "0" });
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    r.send(concat(tone(400), silence(200)));
    expect(r.calls).toHaveLength(0);
    r.send(silence(400));
    await tick();
    expect(r.calls).toHaveLength(1);
    expect(call(r.calls, 0).opts).toEqual({ hints: ["Betty", "Betty Bee"] });
    call(r.calls, 0).resolve("plain");
    await tick();
    expect(r.segments.map((s) => [s.text, s.final])).toEqual([["plain", true]]);
    expect(r.timings).toMatchObject([{ early: false }]);

    r.send(concat(tone(400), silence(600)));
    await tick();
    call(r.calls, 1).resolve("   ");
    await tick();
    expect(r.segments).toHaveLength(1);
    expect(r.timings).toHaveLength(1);
  });

  it("waits for speech worth sending, reuses an early answer on leave, and drops a draft for a meeting that left", async () => {
    const r = rig();
    await r.adapter.join(r.meeting, { displayName: "Betty Bee", voice: false });
    // Under QUORUM_COMPANION_MIN_SPEECH_MS of speech: nothing is asked early.
    r.send(concat(tone(200), silence(200)));
    expect(r.calls).toHaveLength(0);
    r.send(silence(400));
    r.send(concat(tone(400), silence(200)));
    expect(r.calls).toHaveLength(1);
    const leaving = r.adapter.leave(r.meeting);
    call(r.calls, 0).resolve("last words");
    await leaving;
    expect(r.calls).toHaveLength(1);
    expect(r.segments.map((s) => [s.text, s.final])).toEqual([["last words", true]]);
    expect(r.meeting.state).toBe("ended");

    // A meeting erased while the early request runs publishes nothing.
    const gone = rig();
    await gone.adapter.join(gone.meeting, { displayName: "Betty Bee", voice: false });
    gone.send(concat(tone(400), silence(200)));
    await gone.adapter.erase(gone.meeting);
    call(gone.calls, 0).resolve("nobody hears this");
    await tick();
    expect(gone.segments).toEqual([]);
  });
});

describe("companion platform end to end", () => {
  const stt = new FakeStt();
  let h: Harness | undefined;

  beforeAll(async () => {
    await stt.start();
  });
  afterAll(async () => {
    await stt.stop();
  });
  beforeEach(async () => {
    stt.bodies = [];
    stt.replies = [];
    const dir = tempDir();
    h = await startHarness({
      QUORUM_TRANSCRIBE_URL: stt.url,
      QUORUM_TRANSCRIBE_TOKEN_FILE: writeSecret(dir, "stt", "stt-token"),
      // One try per segment, so a scripted failure is a drop (retries: discord-units tests).
      QUORUM_TRANSCRIBE_MAX_ATTEMPTS: "1",
      QUORUM_COMPANION_SILENCE_MS: "100",
      QUORUM_COMPANION_MIN_SPEECH_MS: "60",
      QUORUM_COMPANION_MAX_SEGMENT_S: "5",
      QUORUM_COMPANION_MAX_CHUNK_BYTES: "65536",
      QUORUM_CHAT_CONFIRM_TIMEOUT_MS: "300",
      QUORUM_CHAT_CONFIRM_POLL_MS: "20",
    });
  });
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  function harness(): Harness {
    if (!h) throw new Error("no harness");
    return h;
  }

  async function join(args: Record<string, unknown> = {}): Promise<string> {
    const r = await harness().call("meeting.join", {
      platform: "companion",
      display_name: "Betty Bee",
      host_name: "Ana",
      ...args,
    });
    expect(r).toMatchObject({ ok: true, platform: "companion", state: "live" });
    return r.meeting_id as string;
  }

  function audio(
    id: string,
    channel: string,
    seq: number | string,
    body: Buffer,
    method = "POST",
  ): Promise<Response> {
    const q = new URLSearchParams({ meeting_id: id, channel, seq: String(seq) });
    return fetch(`${harness().q.url}/companion/audio?${q}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}` },
      ...(method === "POST" ? { body: new Uint8Array(body) } : {}),
    });
  }

  function outbox(id: string, after?: string, method = "GET"): Promise<Response> {
    const q = new URLSearchParams({ meeting_id: id, ...(after === undefined ? {} : { after }) });
    return fetch(`${harness().q.url}/companion/outbox?${q}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
  }

  function report(q: Record<string, string>, method = "POST"): Promise<Response> {
    return fetch(`${harness().q.url}/companion/speech?${new URLSearchParams(q)}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
  }

  it("transcribes each channel into segments attributed to the host and the call", async () => {
    const id = await join();
    const sse = await openSse(`${harness().q.url}/events?meeting_id=${id}`);
    stt.replies.push({ status: 200, body: { text: "hello from the call" } });
    stt.replies.push({ status: 200, body: { text: "hello from Ana" } });
    const speech = bytes(concat(tone(300), silence(120)));
    const r1 = await audio(id, "call", 0, speech);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ seq: 0, duplicate: false });
    await sse.waitFor((evs) => evs.some((e) => e.type === "segment"));
    expect((await audio(id, "mic", 0, speech)).status).toBe(200);
    await sse.waitFor((evs) => evs.filter((e) => e.type === "segment").length === 2);
    const segs = sse.events.filter((e) => e.type === "segment");
    expect(segs[0]).toMatchObject({
      speaker: CALL_SPEAKER,
      text: "hello from the call",
      final: true,
    });
    expect(segs[1]).toMatchObject({ speaker: { id: "host", name: "Ana" }, text: "hello from Ana" });
    expect(stt.bodies[0]?.headers["x-api-key"]).toBe("stt-token");
    expect(stt.bodies[0]?.body.includes(Buffer.from("WAVE"))).toBe(true);
    sse.close();
  });

  it("accepts chunks in order only and acknowledges resends", async () => {
    const id = await join({ host_name: undefined });
    const quiet = bytes(silence(100));
    expect((await audio(id, "call", 0, quiet)).status).toBe(200);
    const gap = await audio(id, "call", 2, quiet);
    expect(gap.status).toBe(409);
    expect(await gap.json()).toMatchObject({ expected_seq: 1 });
    const resend = await audio(id, "call", 0, quiet);
    expect(await resend.json()).toEqual({ seq: 0, duplicate: true });
    expect((await audio(id, "call", 1, Buffer.alloc(3))).status).toBe(400);
    expect((await audio(id, "video", 1, quiet)).status).toBe(400);
    expect((await audio(id, "call", "x", quiet)).status).toBe(400);
    expect((await audio(id, "call", 1, Buffer.alloc(65538))).status).toBe(413);
    expect((await audio("m_missing", "call", 0, quiet)).status).toBe(404);
    expect((await audio(id, "call", 1, quiet, "GET")).status).toBe(405);
  });

  it("names the mic channel Host when no host_name is given and drops failed transcriptions", async () => {
    const id = await join({ host_name: undefined });
    const sse = await openSse(`${harness().q.url}/events?meeting_id=${id}`);
    stt.replies.push({ status: 500, body: { error: "boom" } });
    stt.replies.push({ status: 200, body: { text: "second try" } });
    const speech = bytes(concat(tone(300), silence(120)));
    await audio(id, "mic", 0, speech);
    await audio(id, "mic", 1, speech);
    await sse.waitFor((evs) => evs.some((e) => e.type === "segment"));
    const segs = sse.events.filter((e) => e.type === "segment");
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ speaker: { name: DEFAULT_HOST_NAME }, text: "second try" });
    const metrics = await (
      await fetch(`${harness().q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_transcript_segments_dropped_total{adapter="companion"} 1');
    sse.close();
  });

  it("counts a noise burst the VAD drops, without sending it to transcription", async () => {
    const id = await join();
    // 40 ms of speech under the 60 ms minimum: the gate eats the utterance before transcription.
    const noise = bytes(concat(tone(40), silence(120)));
    expect((await audio(id, "call", 0, noise)).status).toBe(200);
    const metrics = await (
      await fetch(`${harness().q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_companion_vad_dropped_total{channel="call"} 1');
    expect(stt.bodies).toEqual([]);
  });

  it("queues chat lines for the companion window and confirms once they are fetched", async () => {
    const id = await join();
    const plain = await harness().call("chat.post", { meeting_id: id, text: "consent notice" });
    expect(plain).toMatchObject({ ok: true, delivery: "unconfirmed" });
    const confirming = harness().call("chat.post", {
      meeting_id: id,
      text: "an answer",
      confirm: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    const res = await outbox(id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { lines: { seq: number; text: string }[]; next_seq: number };
    expect(body.lines.map((l) => l.text)).toEqual(["consent notice", "an answer"]);
    expect(body.next_seq).toBe(2);
    expect(await confirming).toMatchObject({ ok: true, delivery: "confirmed" });
    const later = (await (await outbox(id, "2")).json()) as { lines: unknown[]; next_seq: number };
    expect(later).toEqual({ lines: [], next_seq: 2, first_seq: 1, tone: false });
    const unread = await harness().call("chat.post", {
      meeting_id: id,
      text: "nobody reads",
      confirm: true,
    });
    expect(unread).toMatchObject({ ok: true, delivery: "unconfirmed" });
    const metrics = await (
      await fetch(`${harness().q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain(
      'quorum_chat_lines_total{platform="companion",delivery="unconfirmed"} 2\n',
    );
    expect(metrics).toContain(
      'quorum_chat_lines_total{platform="companion",delivery="confirmed"} 1\n',
    );
    expect((await outbox(id, "-1")).status).toBe(400);
    expect((await outbox(id, undefined, "POST")).status).toBe(405);
    expect((await outbox("m_missing")).status).toBe(404);
  });

  it("counts and warns when the outbox overflows, and tells the window what it lost", async () => {
    const warns: Record<string, unknown>[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, ...(fields ?? {}) }),
    };
    const overflow = await startHarness(
      { QUORUM_TRANSCRIBE_URL: stt.url, QUORUM_COMPANION_OUTBOX_MAX: "2" },
      undefined,
      log,
    );
    try {
      const joined = await overflow.call("meeting.join", {
        platform: "companion",
        display_name: "Betty Bee",
      });
      const id = joined.meeting_id as string;
      await overflow.call("chat.post", { meeting_id: id, text: "one" });
      await overflow.call("chat.post", { meeting_id: id, text: "two" });
      await overflow.call("chat.post", { meeting_id: id, text: "three" });
      const res = await fetch(`${overflow.q.url}/companion/outbox?meeting_id=${id}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const body = (await res.json()) as {
        lines: { seq: number }[];
        first_seq: number;
        next_seq: number;
      };
      // Line 1 was evicted: a window polling from cursor 0 can see the gap from first_seq.
      expect(body.lines.map((l) => l.seq)).toEqual([2, 3]);
      expect(body).toMatchObject({ first_seq: 2, next_seq: 3 });
      expect(
        warns.filter((w) => w.msg === "companion: chat outbox full; evicting oldest lines"),
      ).toEqual([
        {
          msg: "companion: chat outbox full; evicting oldest lines",
          evicted_from_seq: 1,
          evicted_to_seq: 1,
          evicted: 1,
          kept: 2,
        },
      ]);
      const metrics = await (
        await fetch(`${overflow.q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).text();
      expect(metrics).toContain("quorum_companion_outbox_lines_evicted_total 1");
    } finally {
      await overflow.close();
    }
  });

  it("hands the listening tone to the companion through its outbox once it is connected", async () => {
    const id = await join();
    const chime = () => harness().call("say.tone", { meeting_id: id });
    // The companion has not fetched anything yet, so nobody would hear the chime.
    expect(await chime()).toEqual({ ok: true, played: false });
    expect(await (await outbox(id)).json()).toMatchObject({ tone: false });
    expect(await chime()).toEqual({ ok: true, played: true });
    expect(await chime()).toEqual({ ok: true, played: false });
    expect(await (await outbox(id)).json()).toEqual({
      lines: [],
      next_seq: 0,
      first_seq: 1,
      tone: true,
    });
    expect(await (await outbox(id)).json()).toMatchObject({ tone: false });
  });

  it("cannot speak, refuses long host names, and flushes speech on leave", async () => {
    const long = await harness().call("meeting.join", {
      platform: "companion",
      display_name: "Betty",
      host_name: "x".repeat(101),
    });
    expect(long).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    const id = await join();
    expect(await harness().call("say", { meeting_id: id, text: "hi" })).toMatchObject({
      ok: false,
      error: { code: "platform_unavailable" },
    });
    // The companion has no speech of its own to prepare.
    expect(await harness().call("say.prewarm", { meeting_id: id, texts: ["Hello."] })).toEqual({
      ok: true,
      queued: 0,
    });
    const sse = await openSse(`${harness().q.url}/events?meeting_id=${id}`);
    stt.replies.push({ status: 200, body: { text: "last words" } });
    await audio(id, "call", 0, bytes(tone(300)));
    expect(await harness().call("meeting.leave", { meeting_id: id })).toMatchObject({
      ok: true,
      state: "ended",
    });
    await sse.waitFor((evs) => evs.some((e) => e.type === "state" && e.state === "ended"));
    expect(sse.events.find((e) => e.type === "segment")).toMatchObject({ text: "last words" });
    const after = await audio(id, "call", 1, bytes(silence(20)));
    expect(after.status).toBe(409);
    expect((await outbox(id)).status).toBe(409);
    expect(await harness().call("meeting.delete", { meeting_id: id })).toMatchObject({ ok: true });
    sse.close();
  });

  it("sends one padded request for an utterance whose pause runs to its end, as a draft then a final", async () => {
    await harness().close();
    const silenceMs = 500;
    h = await startHarness({
      QUORUM_TRANSCRIBE_URL: stt.url,
      QUORUM_COMPANION_SILENCE_MS: String(silenceMs),
    });
    const id = await join();
    const sse = await openSse(`${harness().q.url}/events?meeting_id=${id}`);
    stt.replies.push({ status: 200, body: { text: "introduce yourself" } });
    await audio(id, "mic", 0, bytes(concat(tone(400), silence(200))));
    await sse.waitFor((evs) => evs.some((e) => e.type === "segment"));
    await audio(id, "mic", 1, bytes(silence(400)));
    await sse.waitFor((evs) => evs.filter((e) => e.type === "segment").length === 2);
    expect(sse.events.filter((e) => e.type === "segment")).toMatchObject([
      { text: "introduce yourself", final: false, speaker: { id: "host", name: "Ana" } },
      { text: "introduce yourself", final: true, speaker: { id: "host", name: "Ana" } },
    ]);
    expect(stt.bodies).toHaveLength(1);
    // The early clip is the 600 ms received so far plus digital silence up to the full pause.
    const form = stt.bodies[0]?.body ?? Buffer.alloc(0);
    const riff = form.indexOf(Buffer.from("RIFF"));
    const wavDataSizeOffset = 40;
    const dataBytes = form.readUInt32LE(riff + wavDataSizeOffset);
    expect(dataBytes).toBe(samplesFor(400 + silenceMs) * 2);
    const wavHeaderBytes = 44;
    const tail = form.subarray(riff + wavHeaderBytes + dataBytes - samplesFor(300) * 2);
    expect(tail.subarray(0, samplesFor(300) * 2).every((b) => b === 0)).toBe(true);
    sse.close();
  });

  it("sends the configured model names to the transcription and speech services", async () => {
    await harness().close();
    const tts = new FakeTts();
    await tts.start();
    try {
      h = await startHarness({
        QUORUM_TRANSCRIBE_URL: stt.url,
        QUORUM_TRANSCRIBE_MODEL: "gateway/stt",
        QUORUM_TTS_URL: tts.url,
        QUORUM_TTS_MODEL: "gateway/tts",
        QUORUM_COMPANION_SILENCE_MS: "100",
      });
      const id = await join({ speech_allowed: true });
      await audio(id, "mic", 0, bytes(concat(tone(400), silence(200))));
      await vi.waitFor(() => expect(stt.bodies).not.toHaveLength(0));
      expect(stt.bodies[0]?.body.toString("latin1")).toContain(
        'name="model"\r\n\r\ngateway/stt\r\n',
      );
      await outbox(id);
      await harness().call("say", { meeting_id: id, text: "Hello.", confirm: false });
      expect(tts.requests[0]?.body).toMatchObject({ model: "gateway/tts" });
      await harness().call("meeting.leave", { meeting_id: id });
    } finally {
      await tts.stop();
    }
  });

  it("speaks through the companion when joined with speech_allowed and settles on its report", async () => {
    await harness().close();
    const tts = new FakeTts();
    await tts.start();
    try {
      h = await startHarness({ QUORUM_TRANSCRIBE_URL: stt.url, QUORUM_TTS_URL: tts.url });
      const bad = await harness().call("meeting.join", {
        platform: "companion",
        display_name: "Betty",
        speech_allowed: "yes",
      });
      expect(bad).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
      const id = await join({ speech_allowed: true });
      await outbox(id);
      const said = harness().call("say", { meeting_id: id, text: "Hello." });
      let clip: { id: number; text: string } | undefined;
      for (let i = 0; i < 100 && !clip; i++) {
        const body = (await (await outbox(id)).json()) as { speech?: { id: number; text: string } };
        clip = body.speech;
        if (!clip) await new Promise((r) => setTimeout(r, 10));
      }
      expect(clip).toMatchObject({ id: 1, text: "Hello." });
      expect(tts.requests[0]?.body).toMatchObject({ input: "Hello." });
      expect((await report({ meeting_id: id, id: "1", status: "played" }, "GET")).status).toBe(405);
      expect((await report({ meeting_id: id, id: "x", status: "played" })).status).toBe(400);
      expect((await report({ meeting_id: id, id: "1", status: "maybe" })).status).toBe(400);
      const missing = await report({ meeting_id: "m_missing", id: "1", status: "played" });
      expect(missing.status).toBe(404);
      const stale = await report({ meeting_id: id, id: "7", status: "played" });
      expect(await stale.json()).toEqual({ id: 7, accepted: false });
      const ok = await report({ meeting_id: id, id: "1", status: "played" });
      expect(await ok.json()).toEqual({ id: 1, accepted: true });
      expect(await said).toMatchObject({ ok: true, queued: true, duration_ms: 0 });
      await harness().call("meeting.leave", { meeting_id: id });
      expect((await report({ meeting_id: id, id: "1", status: "played" })).status).toBe(409);
    } finally {
      await tts.stop();
    }
  });

  it("resolves a confirm:false say once the clip is queued in the outbox", async () => {
    await harness().close();
    const tts = new FakeTts();
    await tts.start();
    try {
      h = await startHarness({ QUORUM_TRANSCRIBE_URL: stt.url, QUORUM_TTS_URL: tts.url });
      const id = await join({ speech_allowed: true });
      await outbox(id);
      const said = harness().call("say", { meeting_id: id, text: "Hello.", confirm: false });
      // The answer comes once the clip is synthesized and waiting in the outbox, before the
      // companion has reported it played.
      expect(await said).toEqual({ ok: true, queued: true });
      let clip: { id: number; text: string } | undefined;
      for (let i = 0; i < 100 && !clip; i++) {
        const body = (await (await outbox(id)).json()) as { speech?: { id: number; text: string } };
        clip = body.speech;
        if (!clip) await new Promise((r) => setTimeout(r, 10));
      }
      expect(clip).toMatchObject({ id: 1, text: "Hello." });
      // The played report is still what settles the chain, and still works after the early
      // answer.
      const ok = await report({ meeting_id: id, id: "1", status: "played" });
      expect(await ok.json()).toEqual({ id: 1, accepted: true });
      await harness().call("meeting.leave", { meeting_id: id });
    } finally {
      await tts.stop();
    }
  });

  it("logs and counts a confirm:false line the companion reports failed after the early answer", async () => {
    await harness().close();
    const tts = new FakeTts();
    await tts.start();
    const warns: Record<string, unknown>[] = [];
    const log: Logger = {
      ...silentLogger,
      warn: (msg, fields) => warns.push({ msg, ...(fields ?? {}) }),
    };
    const own = await startHarness(
      { QUORUM_TRANSCRIBE_URL: stt.url, QUORUM_TTS_URL: tts.url },
      undefined,
      log,
    );
    h = own;
    try {
      const id = await join({ speech_allowed: true });
      await outbox(id);
      expect(await own.call("say", { meeting_id: id, text: "Hello.", confirm: false })).toEqual({
        ok: true,
        queued: true,
      });
      let fetched = false;
      for (let i = 0; i < 100 && !fetched; i++) {
        const body = (await (await outbox(id)).json()) as { speech?: unknown };
        fetched = body.speech !== undefined;
        if (!fetched) await new Promise((r) => setTimeout(r, 10));
      }
      const failed = await report({
        meeting_id: id,
        id: "1",
        status: "failed",
        reason: "mic_muted",
      });
      expect(await failed.json()).toEqual({ id: 1, accepted: true });
      const queuedWarns = () =>
        warns.filter((w) => String(w.msg).startsWith("companion: a queued"));
      for (let i = 0; i < 100 && queuedWarns().length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(queuedWarns()).toEqual([
        expect.objectContaining({
          msg: "companion: a queued line failed after it was handed over",
          meeting_id: id,
        }),
      ]);
      const metrics = await (
        await fetch(`${own.q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).text();
      expect(metrics).toContain('quorum_say_delivery_failures_total{reason="playback_error"} 1');
    } finally {
      await tts.stop();
    }
  });

  it("say.cancel stops the clip the companion is playing and names it in the next outbox fetch", async () => {
    await harness().close();
    const tts = new FakeTts();
    await tts.start();
    try {
      h = await startHarness({ QUORUM_TRANSCRIBE_URL: stt.url, QUORUM_TTS_URL: tts.url });
      const id = await join({ speech_allowed: true });
      await outbox(id);
      const said = harness().call("say", { meeting_id: id, text: "A long answer." });
      let clip: { id: number } | undefined;
      for (let i = 0; i < 100 && !clip; i++) {
        const body = (await (await outbox(id)).json()) as { speech?: { id: number } };
        clip = body.speech;
        if (!clip) await new Promise((r) => setTimeout(r, 10));
      }
      expect(clip).toMatchObject({ id: 1 });
      expect(await harness().call("say.cancel", { meeting_id: id })).toEqual({
        ok: true,
        cancelled: 1,
      });
      expect(await said).toEqual({
        ok: true,
        queued: true,
        synth_ms: expect.any(Number),
        cancelled: true,
      });
      expect(await (await outbox(id)).json()).toMatchObject({ cancel_speech: 1 });
      const late = await report({ meeting_id: id, id: "1", status: "played" });
      expect(await late.json()).toEqual({ id: 1, accepted: false });
      await harness().call("meeting.leave", { meeting_id: id });
      expect(await harness().call("say.cancel", { meeting_id: id })).toMatchObject({
        ok: false,
        error: { code: "not_live" },
      });
    } finally {
      await tts.stop();
    }
  });

  it("answers platform_unavailable without a transcription service", async () => {
    await harness().close();
    h = await startHarness({});
    const r = await harness().call("meeting.join", {
      platform: "companion",
      display_name: "Betty",
    });
    expect(r).toMatchObject({ ok: false, error: { code: "platform_unavailable" } });
  });
});
