import { afterEach, describe, expect, it } from "vitest";
import { CALL_SPEAKER, parseTextSegment } from "../src/companion/adapter.js";
import { openSse, startHarness, TOKEN, type Harness } from "./helpers/harness.js";

/**
 * The text-segment route (QUORUM_COMPANION_TEXT_SEGMENTS, off by default; spike B on
 * hivecommons/hive#21410): a companion that transcribes on the person's own computer POSTs
 * transcribed utterances instead of PCM. The route must be invisible unless the flag is set,
 * must attribute and gate segments exactly as the PCM route does, and must let companion
 * meetings join without QUORUM_TRANSCRIBE_URL when it is.
 */

const SAMPLE_RATE = 16_000;
const MS_PER_S = 1000;
const LOUD = 3000;

/** A square wave loud enough to count as speech (as in companion.test.ts). */
function tone(ms: number): Int16Array {
  const out = new Int16Array((SAMPLE_RATE * ms) / MS_PER_S);
  for (let i = 0; i < out.length; i++) out[i] = i % 2 === 0 ? LOUD : -LOUD;
  return out;
}

function silence(ms: number): Int16Array {
  return new Int16Array((SAMPLE_RATE * ms) / MS_PER_S);
}

function bytes(...parts: Int16Array[]): Uint8Array {
  const n = parts.reduce((sum, p) => sum + p.length, 0);
  const buf = Buffer.alloc(n * 2);
  let at = 0;
  for (const p of parts) {
    for (const v of p) {
      buf.writeInt16LE(v, at);
      at += 2;
    }
  }
  return new Uint8Array(buf);
}

describe("parseTextSegment", () => {
  it("accepts an utterance and rejects what one could not be", () => {
    expect(parseTextSegment({ start_ms: 0, end_ms: 900, text: "hello Betty" })).toEqual({
      start_ms: 0,
      end_ms: 900,
      text: "hello Betty",
    });
    expect(
      parseTextSegment({ start_ms: 100, end_ms: 900, speech_end_ms: 700, text: "hi" }),
    ).toEqual({ start_ms: 100, end_ms: 900, speech_end_ms: 700, text: "hi" });
    for (const bad of [
      undefined,
      null,
      "hello",
      {},
      { start_ms: 0 },
      { start_ms: 0, end_ms: 900 },
      { start_ms: -1, end_ms: 900, text: "hi" },
      { start_ms: 900, end_ms: 0, text: "hi" },
      { start_ms: 0, end_ms: 900, text: "" },
      { start_ms: 0, end_ms: 900, text: 7 },
      { start_ms: 0, end_ms: 900, speech_end_ms: -1, text: "hi" },
      { start_ms: 0, end_ms: Number.POSITIVE_INFINITY, text: "hi" },
      { start_ms: 0, end_ms: 900, text: "x".repeat(2001) },
    ]) {
      expect(parseTextSegment(bad), `${JSON.stringify(bad)}`).toBeUndefined();
    }
  });
});

describe("companion text segments", () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  function harness(): Harness {
    if (!h) throw new Error("no harness");
    return h;
  }

  async function join(host_name = "Ana"): Promise<string> {
    const r = await harness().call("meeting.join", {
      platform: "companion",
      display_name: "Betty Bee",
      host_name,
    });
    expect(r).toMatchObject({ ok: true, platform: "companion", state: "live" });
    return r.meeting_id as string;
  }

  function segment(
    id: string,
    channel: string,
    seq: number | string,
    body: unknown,
    method = "POST",
  ): Promise<Response> {
    const q = new URLSearchParams({ meeting_id: id, channel, seq: String(seq) });
    return fetch(`${harness().q.url}/companion/segments?${q}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST"
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    });
  }

  it("answers 404 unless the flag is set, and needs no transcriber when it is", async () => {
    // Off (the default): the route is not there and a join still needs the Whisper service.
    h = await startHarness({});
    const notThere = await fetch(`${harness().q.url}/companion/segments`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(notThere.status).toBe(404);
    const noStt = await harness().call("meeting.join", {
      platform: "companion",
      display_name: "Betty Bee",
    });
    expect(noStt).toMatchObject({ ok: false, error: { code: "platform_unavailable" } });
    await h.close();
    h = undefined;

    // On: the route answers and a join succeeds with no QUORUM_TRANSCRIBE_URL at all.
    h = await startHarness({ QUORUM_COMPANION_TEXT_SEGMENTS: "true" });
    const id = await join();
    const r = await segment(id, "mic", 0, { start_ms: 0, end_ms: 900, text: "hello Betty" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ seq: 0, duplicate: false });
  });

  it("turns segments into the same segment events as PCM, attributed per channel", async () => {
    h = await startHarness({ QUORUM_COMPANION_TEXT_SEGMENTS: "true" });
    const id = await join();
    const sse = await openSse(`${harness().q.url}/events?meeting_id=${id}`);
    await segment(id, "call", 0, {
      start_ms: 0,
      end_ms: 1500,
      speech_end_ms: 1200,
      text: "hello from the call",
    });
    await segment(id, "mic", 0, { start_ms: 300, end_ms: 2100, text: "hello from Ana" });
    await sse.waitFor((evs) => evs.filter((e) => e.type === "segment").length === 2);
    const segs = sse.events.filter((e) => e.type === "segment");
    expect(segs[0]).toMatchObject({
      speaker: CALL_SPEAKER,
      text: "hello from the call",
      final: true,
      start: 0,
      end: 1.5,
    });
    expect(segs[1]).toMatchObject({
      speaker: { id: "host", name: "Ana" },
      text: "hello from Ana",
      final: true,
      start: 0.3,
      end: 2.1,
    });
    sse.close();
  });

  it("accepts segments in order only and acknowledges resends", async () => {
    h = await startHarness({ QUORUM_COMPANION_TEXT_SEGMENTS: "true" });
    const id = await join();
    await segment(id, "call", 0, { start_ms: 0, end_ms: 100, text: "one" });
    const gap = await segment(id, "call", 2, { start_ms: 0, end_ms: 100, text: "three" });
    expect(gap.status).toBe(409);
    expect(await gap.json()).toMatchObject({ expected_seq: 1 });
    const resend = await segment(id, "call", 0, { start_ms: 0, end_ms: 100, text: "one" });
    expect(await resend.json()).toEqual({ seq: 0, duplicate: true });
    // The text route's seq counter is independent of the audio route's.
    await segment(id, "mic", 0, { start_ms: 0, end_ms: 100, text: "mic one" });
    const micGap = await segment(id, "mic", 5, { start_ms: 0, end_ms: 100, text: "mic six" });
    expect(await micGap.json()).toMatchObject({ expected_seq: 1 });
    // Bad requests answer like the audio route.
    expect((await segment(id, "video", 0, { start_ms: 0, end_ms: 1, text: "x" })).status).toBe(400);
    expect((await segment(id, "call", "x", { start_ms: 0, end_ms: 1, text: "x" })).status).toBe(
      400,
    );
    expect((await segment(id, "call", 1, "not json")).status).toBe(400);
    expect((await segment(id, "call", 1, { start_ms: 10, end_ms: 0, text: "x" })).status).toBe(400);
    expect((await segment(id, "call", 1, { start_ms: 0, end_ms: 1, text: "" })).status).toBe(400);
    expect(
      (await segment("m_missing", "call", 0, { start_ms: 0, end_ms: 1, text: "x" })).status,
    ).toBe(404);
    expect((await segment(id, "call", 1, undefined, "GET")).status).toBe(405);
    await harness().call("meeting.leave", { meeting_id: id });
    expect((await segment(id, "call", 1, { start_ms: 0, end_ms: 1, text: "late" })).status).toBe(
      409,
    ); // Every refusal is counted by route and status; the accepted requests are not.
    const metrics = await (
      await fetch(`${harness().q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    const rejected = (status: string): string =>
      `quorum_companion_requests_rejected_total{route="segments",status="${status}"}`;
    expect(metrics).toContain(`${rejected("409")} 3`);
    expect(metrics).toContain(`${rejected("400")} 5`);
    expect(metrics).toContain(`${rejected("404")} 1`);
    expect(metrics).toContain(`${rejected("405")} 1`);
    // The audio route was never requested: its series are the ones seeded at 0 when the
    // companion adapter registers (#513), so none of them may have moved.
    expect(metrics).not.toMatch(
      /quorum_companion_requests_rejected_total\{route="audio"[^}]*\} [1-9]/,
    );
  });

  it("keeps the audio route working unchanged alongside the flag", async () => {
    h = await startHarness({ QUORUM_COMPANION_TEXT_SEGMENTS: "true" });
    const id = await join();
    // A text segment does not advance the audio seq counter...
    await segment(id, "call", 0, { start_ms: 0, end_ms: 100, text: "one" });
    const audio = await fetch(
      `${harness().q.url}/companion/audio?meeting_id=${id}&channel=call&seq=0`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(3200),
      },
    );
    // ...and the audio chunk is stored as seq 0 (no gap), even after text seq 0.
    expect(audio.status).toBe(200);
    expect(await audio.json()).toEqual({ seq: 0, duplicate: false });
  });

  it("segments mic speech without a transcriber: no 500, no drop, no segment from audio", async () => {
    // Text-segment mode with no QUORUM_TRANSCRIBE_URL: the companion keeps streaming mic audio
    // for barge-in, and that audio contains speech. It must be accepted and segmented, but not
    // transcribed (there is no service) and not counted as dropped.
    h = await startHarness({ QUORUM_COMPANION_TEXT_SEGMENTS: "true", QUORUM_BARGE_IN: "true" });
    const id = await join();
    const sse = await openSse(`${harness().q.url}/events?meeting_id=${id}`);
    const chunks = [
      // Speech then a short silence: long enough to start an early transcription.
      bytes(tone(400), silence(200)),
      // More silence: the utterance ends and would be sent for a final transcription.
      bytes(silence(600)),
      bytes(tone(400), silence(800)),
    ];
    for (const [seq, body] of chunks.entries()) {
      const r = await fetch(
        `${harness().q.url}/companion/audio?meeting_id=${id}&channel=mic&seq=${seq}`,
        { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body },
      );
      expect(r.status, `chunk ${seq}`).toBe(200);
      expect(await r.json()).toEqual({ seq, duplicate: false });
    }
    // A text segment after the audio: once its event arrives, any segment the audio could have
    // produced would have arrived before it.
    await segment(id, "mic", 0, { start_ms: 0, end_ms: 400, text: "from the companion" });
    await sse.waitFor((evs) => evs.some((e) => e.type === "segment"));
    expect(sse.events.filter((e) => e.type === "segment")).toEqual([
      expect.objectContaining({ text: "from the companion" }),
    ]);
    const metrics = await (
      await fetch(`${harness().q.url}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(metrics).toContain('quorum_transcript_segments_dropped_total{adapter="companion"} 0');
    sse.close();
  });

  it("answers 413 for a JSON body over QUORUM_COMPANION_MAX_CHUNK_BYTES", async () => {
    h = await startHarness({
      QUORUM_COMPANION_TEXT_SEGMENTS: "true",
      QUORUM_COMPANION_MAX_CHUNK_BYTES: "1024",
    });
    const id = await join();
    const big = await segment(id, "mic", 0, { start_ms: 0, end_ms: 900, text: "x".repeat(1500) });
    expect(big.status).toBe(413);
    // The rejected body did not take the seq.
    const ok = await segment(id, "mic", 0, { start_ms: 0, end_ms: 900, text: "hello" });
    expect(await ok.json()).toEqual({ seq: 0, duplicate: false });
  });
});
