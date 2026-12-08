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
});
