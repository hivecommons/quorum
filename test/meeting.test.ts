import { describe, expect, it } from "vitest";
import { createLogger } from "../src/log.js";
import {
  Meeting,
  Registry,
  newMeetingId,
  type QuorumEvent,
  type TranscriptEviction,
} from "../src/meeting.js";

const alice = { id: "alice", name: "Alice" };
const bob = { id: "bob", name: "Bob" };

function meeting(bufferSize = 10): { m: Meeting; events: QuorumEvent[] } {
  const m = new Meeting({ platform: "google_meet", bufferSize, displayName: "Hive" });
  const events: QuorumEvent[] = [];
  m.onEvent((e) => events.push(e));
  return { m, events };
}

describe("Meeting", () => {
  it("generates distinct ids", () => {
    expect(newMeetingId()).toMatch(/^m_[A-Za-z0-9_-]+$/);
    expect(newMeetingId()).not.toBe(newMeetingId());
  });

  it("numbers segments and chat with one monotonic seq", () => {
    const { m, events } = meeting();
    m.addSegment({ key: "a", speaker: alice, text: "hello", start: 1, end: 2, final: true });
    m.addChat({ author: alice, text: "link", at: "2026-01-01T00:00:00.000Z" });
    m.addSegment({ key: "b", speaker: alice, text: "world", start: 3, end: 4, final: true });
    expect(events.map((e) => ("seq" in e ? e.seq : 0))).toEqual([1, 2, 3]);
    expect(m.lastSeq).toBe(3);
    expect(m.readSegments().segments.map((s) => s.text)).toEqual(["hello", "world"]);
    expect(m.participants).toEqual([alice]);
  });

  it("drops empty text, identical re-sends and drafts after a final", () => {
    const { m, events } = meeting();
    expect(
      m.addSegment({ key: "a", speaker: alice, text: "  ", start: 0, end: 0, final: false }),
    ).toBeUndefined();
    expect(m.addChat({ author: alice, text: " ", at: "x" })).toBeUndefined();
    m.addSegment({ key: "a", speaker: alice, text: "hel", start: 0, end: 1, final: false });
    m.addSegment({ key: "a", speaker: alice, text: "hel", start: 0, end: 1, final: false });
    m.addSegment({ key: "a", speaker: alice, text: "hello", start: 0, end: 1, final: false });
    m.addSegment({ key: "a", speaker: alice, text: "hello", start: 0, end: 1, final: true });
    m.addSegment({ key: "a", speaker: alice, text: "hello", start: 0, end: 1, final: true });
    m.addSegment({ key: "a", speaker: alice, text: "hello again", start: 0, end: 1, final: false });
    expect(events.map((e) => e.type === "segment" && [e.text, e.final])).toEqual([
      ["hel", false],
      ["hello", false],
      ["hello", true],
    ]);
  });

  it("replaces a corrected final in the buffer under a new seq", () => {
    const { m } = meeting();
    m.addSegment({ key: "a", speaker: alice, text: "helo", start: 0, end: 1, final: true });
    m.addSegment({ key: "b", speaker: alice, text: "next", start: 1, end: 2, final: true });
    m.addSegment({ key: "a", speaker: alice, text: "hello", start: 0, end: 1, final: true });
    const { segments, next_seq } = m.readSegments();
    expect(segments.map((s) => [s.seq, s.text])).toEqual([
      [2, "next"],
      [3, "hello"],
    ]);
    expect(next_seq).toBe(3);
  });

  it("bounds the buffer and the replay ring", () => {
    const { m } = meeting(2);
    for (let i = 0; i < 4; i++) {
      m.addSegment({
        key: String(i),
        speaker: alice,
        text: `t${i}`,
        start: i,
        end: i,
        final: true,
      });
    }
    expect(m.readSegments().segments.map((s) => s.text)).toEqual(["t2", "t3"]);
    expect(m.replayAfter(0).length).toBe(2);
  });

  it("flags reads whose cursor asks for evicted history (#259)", () => {
    const { m } = meeting(2);
    for (let i = 0; i < 4; i++) {
      m.addSegment({
        key: String(i),
        speaker: alice,
        text: `t${i}`,
        start: i,
        end: i,
        final: true,
      });
    }
    // Seqs 1 and 2 were evicted: a reader from the start, or holding only seq 1, missed history.
    expect(m.readSegments(0).truncated).toBe(true);
    expect(m.readSegments(1).truncated).toBe(true);
    // A reader whose cursor is at or past the last evicted seq missed nothing.
    expect(m.readSegments(2).truncated).toBeUndefined();
    expect(m.readSegments(4).truncated).toBeUndefined();
  });

  it("reports each overflow episode once, not per evicted segment (#259)", () => {
    const evictions: TranscriptEviction[] = [];
    const m = new Meeting({
      platform: "google_meet",
      bufferSize: 2,
      displayName: "Hive",
      onEvict: (e) => evictions.push(e),
    });
    for (let i = 0; i < 4; i++) {
      m.addSegment({
        key: String(i),
        speaker: alice,
        text: `t${i}`,
        start: i,
        end: i,
        final: true,
      });
    }
    // Both buffers overflow on the same adds: one signal each, not one per evicted segment.
    expect(evictions).toEqual([
      { buffer: "segments", seq: 1 },
      { buffer: "replay", seq: 1 },
    ]);
    // A corrected final replaces its entry without evicting, so the episode ends...
    m.addSegment({ key: "2", speaker: alice, text: "t2 fixed", start: 2, end: 2, final: true });
    expect(evictions).toHaveLength(2);
    // ...and the next overflow is a new episode, reported again.
    m.addSegment({ key: "9", speaker: alice, text: "t9", start: 9, end: 9, final: true });
    expect(evictions).toEqual([
      { buffer: "segments", seq: 1 },
      { buffer: "replay", seq: 1 },
      { buffer: "segments", seq: 4 },
    ]);
  });

  it("clears the truncation signal with the transcript (#259)", () => {
    const { m } = meeting(1);
    m.addSegment({ key: "a", speaker: alice, text: "one", start: 0, end: 1, final: true });
    m.addSegment({ key: "b", speaker: alice, text: "two", start: 1, end: 2, final: true });
    expect(m.readSegments().truncated).toBe(true);
    m.clearTranscript();
    expect(m.readSegments()).toEqual({ segments: [], next_seq: 0 });
    m.addSegment({ key: "c", speaker: alice, text: "three", start: 2, end: 3, final: true });
    expect(m.readSegments().truncated).toBeUndefined();
  });

  it("reads after a cursor and keeps the cursor when nothing is new", () => {
    const { m } = meeting();
    m.addSegment({ key: "a", speaker: alice, text: "one", start: 0, end: 1, final: true });
    m.addSegment({ key: "b", speaker: alice, text: "draft", start: 0, end: 1, final: false });
    expect(m.readSegments(1)).toEqual({ segments: [], next_seq: 1 });
    expect(m.readSegments(7)).toEqual({ segments: [], next_seq: 7 });
    expect(m.readSegments(-3).next_seq).toBe(1);
    expect(m.replayAfter(1).map((e) => e.type)).toEqual(["segment"]);
  });

  it("reads chat lines after a cursor, interleaved with segments", () => {
    const { m } = meeting();
    m.addSegment({ key: "a", speaker: alice, text: "one", start: 0, end: 1, final: true });
    m.addChat({ author: alice, text: "hi", at: "2026-01-01T00:00:00.000Z" });
    m.addSegment({ key: "b", speaker: alice, text: "two", start: 1, end: 2, final: true });
    m.addChat({ author: bob, text: "link please", at: "2026-01-01T00:00:01.000Z" });
    expect(m.readChat()).toEqual({
      lines: [
        { meeting_id: m.id, seq: 2, author: alice, text: "hi", at: "2026-01-01T00:00:00.000Z" },
        {
          meeting_id: m.id,
          seq: 4,
          author: bob,
          text: "link please",
          at: "2026-01-01T00:00:01.000Z",
        },
      ],
      next_seq: 4,
    });
    // A cursor from readSegments also fits: chat and segments share the seq counter.
    expect(m.readChat(2)).toEqual({
      lines: [
        {
          meeting_id: m.id,
          seq: 4,
          author: bob,
          text: "link please",
          at: "2026-01-01T00:00:01.000Z",
        },
      ],
      next_seq: 4,
    });
    expect(m.readChat(4)).toEqual({ lines: [], next_seq: 4 });
    expect(m.readChat(9)).toEqual({ lines: [], next_seq: 9 });
  });

  it("bounds chat lines with the same replay ring as the segments", () => {
    const { m } = meeting(2);
    for (let i = 0; i < 4; i++) {
      m.addChat({ author: alice, text: `c${i}`, at: String(i) });
    }
    expect(m.readChat().lines.map((l) => l.text)).toEqual(["c2", "c3"]);
    expect(m.readChat(2).next_seq).toBe(4);
    // Evicted chat lines after the cursor answer truncated, like readSegments (#259): c0 and c1
    // (seq 1 and 2) were dropped, so a cursor below 2 is truncated and one at 2 is not.
    expect(m.readChat(0).truncated).toBe(true);
    expect(m.readChat(1).truncated).toBe(true);
    expect(m.readChat(2).truncated).toBeUndefined();
  });

  it("emits state changes, keeps terminal states and records endedAt", () => {
    const { m, events } = meeting();
    expect(m.setState("joining")).toBe(true);
    expect(m.setState("joining")).toBe(false);
    expect(m.setState("lobby", "needs_help")).toBe(true);
    expect(m.setState("ended", "left")).toBe(true);
    expect(m.endedAt).toBeTypeOf("number");
    expect(m.setState("live")).toBe(false);
    expect(m.terminal).toBe(true);
    expect(events).toEqual([
      { type: "state", meeting_id: m.id, state: "joining" },
      { type: "state", meeting_id: m.id, state: "lobby", reason: "needs_help" },
      { type: "state", meeting_id: m.id, state: "ended", reason: "left" },
    ]);
  });

  it("attaches extra fields to a requested event", () => {
    const { m, events } = meeting();
    m.setState("requested", undefined, { guild_id: "1" });
    expect(events[0]).toMatchObject({ state: "requested", guild_id: "1" });
  });

  it("carries schedule_id on every state event of a scheduled meeting", () => {
    const { m, events } = meeting();
    m.scheduleId = "s_abc";
    m.setState("joining");
    m.setState("live");
    expect(events.map((e) => (e.type === "state" ? e.schedule_id : undefined))).toEqual([
      "s_abc",
      "s_abc",
    ]);
  });

  it("logs one info line per state transition when a logger is wired", () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("info", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const m = new Meeting({ platform: "zoom", bufferSize: 5, displayName: "Hive", log });
    m.setState("joining");
    m.setState("joining");
    m.setState("live");
    m.setState("ended", "left");
    m.setState("live");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({
      level: "info",
      msg: "meeting state changed",
      meeting_id: m.id,
      platform: "zoom",
      state: "joining",
    });
    expect(lines[0]).not.toHaveProperty("reason");
    expect(lines[1]).toMatchObject({ state: "live" });
    expect(lines[2]).toMatchObject({ state: "ended", reason: "left" });
  });

  it("tracks participants and clears the transcript", () => {
    const { m } = meeting();
    m.addParticipant({ id: "", name: "nobody" });
    m.addParticipant(alice);
    m.addParticipant({ id: "alice", name: "Other" });
    expect(m.participants).toEqual([alice]);
    m.removeParticipant("alice");
    expect(m.participants).toEqual([]);
    m.addSegment({ key: "a", speaker: alice, text: "x", start: 0, end: 0, final: true });
    m.addChat({ author: alice, text: "y", at: "x" });
    m.clearTranscript();
    expect(m.readSegments().segments).toEqual([]);
    expect(m.readChat().lines).toEqual([]);
    expect(m.replayAfter(0)).toEqual([]);
    m.addSegment({ key: "a", speaker: alice, text: "x", start: 0, end: 0, final: true });
    expect(m.readSegments().segments.length).toBe(1);
  });
});

describe("Registry", () => {
  it("adds, finds, streams and removes meetings", () => {
    const r = new Registry(1000);
    const events: QuorumEvent[] = [];
    const removed: string[] = [];
    const off = r.onEvent((e) => events.push(e));
    r.onRemoved((id) => removed.push(id));
    const a = r.add(new Meeting({ platform: "zoom", bufferSize: 5 }));
    const b = r.add(new Meeting({ platform: "zoom", bufferSize: 5 }));
    a.nativeId = "1";
    b.nativeId = "1";
    expect(r.get(a.id)).toBe(a);
    expect(r.all().length).toBe(2);
    expect(r.findActive((m) => m.nativeId === "1")).toBeDefined();
    a.setState("joining");
    expect(events.length).toBe(1);
    off();
    a.setState("live");
    expect(events.length).toBe(1);
    r.remove(a.id);
    r.remove(a.id);
    expect(removed).toEqual([a.id]);
    b.setState("ended");
    expect(r.findActive(() => true)).toBeUndefined();
  });

  it("sweeps terminal meetings past retention", () => {
    const r = new Registry(1000);
    const a = r.add(new Meeting({ platform: "zoom", bufferSize: 5 }));
    const b = r.add(new Meeting({ platform: "zoom", bufferSize: 5 }));
    a.setState("ended");
    expect(r.sweep((a.endedAt ?? 0) + 500)).toBe(0);
    expect(r.sweep((a.endedAt ?? 0) + 1500)).toBe(1);
    expect(r.get(b.id)).toBe(b);
    expect(r.sweep()).toBe(0);
  });

  it("logs at debug how many meetings a sweep forgot", () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const r = new Registry(1000, log);
    const a = r.add(new Meeting({ platform: "zoom", bufferSize: 5 }));
    r.add(new Meeting({ platform: "zoom", bufferSize: 5 }));
    a.setState("ended");
    expect(r.sweep((a.endedAt ?? 0) + 500)).toBe(0);
    expect(lines).toHaveLength(0);
    expect(r.sweep((a.endedAt ?? 0) + 1500)).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "debug", msg: "meeting retention sweep", removed: 1 });
  });
});
