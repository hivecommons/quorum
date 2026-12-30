import { afterEach, beforeAll, beforeEach, afterAll, describe, expect, it } from "vitest";
import type { Logger } from "../src/log.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import {
  resyncAppliedLogger,
  startHarness,
  tempDir,
  until,
  writeSecret,
  type Harness,
} from "./helpers/harness.js";

/**
 * #259: evicting the oldest buffered segments is not silent. A meeting whose transcript buffer
 * overflows logs one line per overflow episode (not per segment) and answers truncated:true to a
 * transcript.read whose after_seq asks for evicted history, so a consumer reading late can tell
 * a truncated history from a quiet meeting.
 */

const fake = new FakeVexa();
let h: Harness;

interface Line {
  msg: string;
  fields?: Record<string, unknown>;
}

const lines: Line[] = [];
const log: Logger = {
  debug: () => undefined,
  info: (msg, fields) => lines.push({ msg, fields }),
  warn: (msg, fields) => lines.push({ msg, fields }),
  error: () => undefined,
};
const resyncLog = resyncAppliedLogger();

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.stop());

beforeEach(async () => {
  fake.reset();
  lines.length = 0;
  await until(() => fake.sockets.size === 0);
  fake.requests.length = 0;
  fake.subscribeFrames.length = 0;
  resyncLog.reset();
  h = await startHarness(
    {
      QUORUM_VEXA_URL: fake.url,
      QUORUM_VEXA_API_KEY_FILE: writeSecret(tempDir(), "vexa", fake.apiKey),
      QUORUM_VEXA_WS_BACKOFF_MIN_MS: "10",
      QUORUM_VEXA_WS_BACKOFF_MAX_MS: "20",
      QUORUM_TRANSCRIPT_BUFFER: "2",
    },
    undefined,
    resyncLog.wrap(log),
  );
});
afterEach(() => h.close());

const MEET = "https://meet.google.com/abc-defg-hij";

/** Joins the fake meeting and drives it live; returns the meeting id. */
async function liveMeeting(): Promise<string> {
  const join = await h.call("meeting.join", { url: MEET, display_name: "Hive" });
  expect(join).toMatchObject({ ok: true, platform: "google_meet" });
  const id = join.meeting_id as string;
  await until(() => fake.sockets.size > 0 && fake.subscribeFrames.length > 0);
  // The adapter reads the bot's row once over REST when the feed opens, and applies it. Wait
  // for that apply before sending frames, or it could undo them.
  await until(resyncLog.applied);
  fake.broadcast({
    type: "meeting.status",
    meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
    payload: { status: "active" },
  });
  await until(() => h.q.quorum.registry.get(id)?.state === "live");
  return id;
}

describe("transcript buffer eviction", () => {
  it("logs once per overflow episode and flags truncated reads (#259)", async () => {
    const id = await liveMeeting();
    const segment = (text: string, sid: string) => ({
      type: "transcript",
      meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
      confirmed: [{ segment_id: sid, speaker: "Alice", text, start: 1, end: 2, completed: true }],
      pending: [],
    });
    for (let i = 1; i <= 4; i++) {
      fake.broadcast(segment(`line ${i}`, `s:${i}`));
    }
    await until(() => h.q.quorum.registry.get(id)?.lastSeq === 4);

    // Seqs 1 and 2 were evicted from the bounded buffer (QUORUM_TRANSCRIPT_BUFFER=2).
    const tr = await h.call("transcript.read", { meeting_id: id });
    expect(tr).toMatchObject({ ok: true, next_seq: 4, truncated: true });
    expect((tr.segments as { seq: number }[]).map((s) => s.seq)).toEqual([3, 4]);

    // A reader whose cursor is at the last evicted seq missed nothing.
    const caughtUp = await h.call("transcript.read", { meeting_id: id, after_seq: 2 });
    expect(caughtUp).toMatchObject({ ok: true, next_seq: 4 });
    expect(caughtUp.truncated).toBeUndefined();

    // One line per overflow episode and buffer, not one per evicted segment.
    const overflows = lines.filter(
      (l) => l.msg === "transcript buffer overflow: oldest history dropped",
    );
    expect(overflows.map((l) => l.fields?.buffer).sort()).toEqual(["replay", "segments"]);
    for (const line of overflows) {
      expect(line.fields).toMatchObject({ meeting_id: id, from_seq: 1, buffer_size: 2 });
    }
  });

  it("stays silent while the buffer holds the whole meeting (#259)", async () => {
    const id = await liveMeeting();
    fake.broadcast({
      type: "transcript",
      meeting: { id: 100, platform: "google_meet", native_id: "abc-defg-hij" },
      confirmed: [
        {
          segment_id: "s:1",
          speaker: "Alice",
          text: "only line",
          start: 1,
          end: 2,
          completed: true,
        },
      ],
      pending: [],
    });
    await until(() => h.q.quorum.registry.get(id)?.lastSeq === 1);
    const tr = await h.call("transcript.read", { meeting_id: id });
    expect(tr).toMatchObject({ ok: true, next_seq: 1 });
    expect(tr.truncated).toBeUndefined();
    expect(lines.filter((l) => l.msg.includes("transcript buffer overflow"))).toEqual([]);
  });
});
