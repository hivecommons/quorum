import { describe, expect, it } from "vitest";
import type { Logger } from "../src/log.js";
import { Meeting, Registry, newMeetingId, type QuorumEvent } from "../src/meeting.js";
import { Metrics } from "../src/metrics.js";

const alice = { id: "alice", name: "Alice" };

function meeting(bufferSize = 10): { m: Meeting; events: QuorumEvent[] } {
  const m = new Meeting({ platform: "google_meet", bufferSize, displayName: "Hive" });
  const events: QuorumEvent[] = [];
  m.onEvent((e) => events.push(e));
  return { m, events };
}

type InfoLine = { msg: string; fields: Record<string, unknown> };

/** A logger that captures info lines, so tests can assert the overflow log fired once. */
function capturingLogger(): { log: Logger; lines: InfoLine[] } {
  const lines: InfoLine[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: (msg, fields) => lines.push({ msg, fields: fields ?? {} }),
    warn: () => undefined,
    error: () => undefined,
  };
  return { log, lines };
}

/** Adds final segments t0..t(n-1), each under its own key. */
function addFinals(m: Meeting, n: number): void {
  for (let i = 0; i < n; i++) {
    m.addSegment({ key: String(i), speaker: alice, text: `t${i}`, start: i, end: i, final: true });
  }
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

  it("reports truncated only to a reader whose cursor is below the evicted segments", () => {
    const { m } = meeting(2);
    addFinals(m, 4);
    // The buffer holds seq 3 and 4; seq 1 and 2 were evicted.
    expect(m.readSegments(0).truncated).toBe(true);
    expect(m.readSegments(1).truncated).toBe(true);
    expect(m.readSegments(2).truncated).toBe(false);
    expect(m.readSegments(3).truncated).toBe(false);
  });

  it("does not report truncated when seq gaps come from drafts and chat, not eviction", () => {
    const { m } = meeting(10);
    m.addSegment({ key: "a", speaker: alice, text: "one", start: 0, end: 1, final: true });
    m.addSegment({ key: "b", speaker: alice, text: "draft", start: 1, end: 2, final: false });
    m.addChat({ author: alice, text: "hi", at: "2026-01-01T00:00:00.000Z" });
    m.addSegment({ key: "c", speaker: alice, text: "two", start: 2, end: 3, final: true });
    // seq 2 and 3 were never final segments, but nothing was evicted: no truncation.
    expect(m.readSegments(0)).toMatchObject({ next_seq: 4, truncated: false });
  });

  it("counts each evicted final segment once and logs one overflow line per episode", () => {
    const { log, lines } = capturingLogger();
    const metrics = new Metrics();
    const m = new Meeting({
      platform: "google_meet",
      bufferSize: 2,
      displayName: "Hive",
      log,
      metrics,
    });
    addFinals(m, 4);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: "transcript buffer overflow: evicting oldest buffered events",
      fields: { platform: "google_meet", buffer_size: 2, evicted_from_seq: 1 },
    });
    // Both evicted final segments counted (the replay ring holds them too, but is not counted).
    expect(metrics.render()).toContain("quorum_transcript_segments_evicted_total 2");

    // clearTranscript ends the episode: a later overflow logs again and reads start fresh.
    m.clearTranscript();
    expect(m.readSegments(0).truncated).toBe(false);
    addFinals(m, 3);
    expect(lines).toHaveLength(2);
    expect(metrics.render()).toContain("quorum_transcript_segments_evicted_total 3");
  });

  it("stays silent without a logger or metrics", () => {
    const { m } = meeting(2);
    expect(() => addFinals(m, 4)).not.toThrow();
    expect(m.readSegments(0).truncated).toBe(true);
  });

  it("reads after a cursor and keeps the cursor when nothing is new", () => {
    const { m } = meeting();
    m.addSegment({ key: "a", speaker: alice, text: "one", start: 0, end: 1, final: true });
    m.addSegment({ key: "b", speaker: alice, text: "draft", start: 0, end: 1, final: false });
    expect(m.readSegments(1)).toEqual({ segments: [], next_seq: 1, truncated: false });
    expect(m.readSegments(7)).toEqual({ segments: [], next_seq: 7, truncated: false });
    expect(m.readSegments(-3).next_seq).toBe(1);
    expect(m.replayAfter(1).map((e) => e.type)).toEqual(["segment"]);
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

  it("tracks participants and clears the transcript", () => {
    const { m } = meeting();
    m.addParticipant({ id: "", name: "nobody" });
    m.addParticipant(alice);
    m.addParticipant({ id: "alice", name: "Other" });
    expect(m.participants).toEqual([alice]);
    m.removeParticipant("alice");
    expect(m.participants).toEqual([]);
    m.addSegment({ key: "a", speaker: alice, text: "x", start: 0, end: 0, final: true });
    m.clearTranscript();
    expect(m.readSegments().segments).toEqual([]);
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
});
