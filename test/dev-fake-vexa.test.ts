import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { until } from "./helpers/harness.js";

/**
 * The e2e suites run against test/helpers/fakeVexa.ts, but README "Local development" tells
 * contributors to run scripts/dev-fake-vexa.mjs — a separate hand-maintained implementation of
 * the same wire protocol. This file spawns the dev script itself and asserts the protocol basics
 * the adapter relies on, so a protocol change that updates the tested fake cannot leave the dev
 * stand-in silently behind (#261).
 */

const SCRIPT = fileURLToPath(new URL("../scripts/dev-fake-vexa.mjs", import.meta.url));
const KEY = "dev-fake-vexa-test-key";

let child: ChildProcessByStdio<null, Readable, Readable>;
let port = 0;

beforeAll(async () => {
  child = spawn(process.execPath, [SCRIPT], {
    env: {
      ...process.env,
      FAKE_VEXA_PORT: "0", // a free port; the startup line reports the one bound
      FAKE_VEXA_KEY: KEY,
      FAKE_VEXA_STEP_MS: "50",
      FAKE_VEXA_LINE_MS: "60",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.resume();
  port = await new Promise<number>((resolve, reject) => {
    let startup = "";
    child.stdout.on("data", (c: Buffer) => {
      startup += c.toString();
      const m = /fake-vexa on http:\/\/127\.0\.0\.1:(\d+)/.exec(startup);
      if (m) resolve(Number(m[1]));
    });
    child.once("error", reject);
  });
});

afterAll(async () => {
  child.kill();
  if (child.exitCode === null) {
    await new Promise<void>((r) => child.once("exit", () => r()));
  }
  child.stdout.destroy();
  child.stderr.destroy();
});

function wsUrl(): string {
  return `ws://127.0.0.1:${port}/ws`;
}

describe("scripts/dev-fake-vexa.mjs", () => {
  it("refuses REST calls without the API key", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/bots`, {
      method: "POST",
      body: JSON.stringify({ platform: "google_meet", native_meeting_id: "no-key" }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ detail: "Invalid API key" });
  });

  it("rejects a /ws connection without the key", async () => {
    const ws = new WebSocket(wsUrl());
    const frames: unknown[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    const code = await new Promise<number>((resolve) => ws.on("close", resolve));
    expect(frames).toEqual([{ type: "error", error: "invalid_api_key" }]);
    expect(code).toBe(4401);
  });

  it("creates a bot and walks it to active over /ws, with transcript and chat", async () => {
    // Bot creation: the row the adapter polls and the /ws walk both key off it.
    const res = await fetch(`http://127.0.0.1:${port}/bots`, {
      method: "POST",
      headers: { "x-api-key": KEY },
      body: JSON.stringify({ platform: "google_meet", native_meeting_id: "abc-defg-hij" }),
    });
    expect(res.status).toBe(201);
    const row = (await res.json()) as {
      id: number;
      platform: string;
      native_meeting_id: string;
      status: string;
    };
    expect(row).toMatchObject({
      platform: "google_meet",
      native_meeting_id: "abc-defg-hij",
      status: "requested",
    });
    const list = await fetch(`http://127.0.0.1:${port}/bots`, { headers: { "x-api-key": KEY } });
    const listed = (await list.json()) as { meetings: unknown[] };
    expect(listed.meetings).toContainEqual(row);

    const meeting = { id: row.id, platform: "google_meet", native_id: "abc-defg-hij" };
    const frames: Record<string, unknown>[] = [];
    const ws = new WebSocket(wsUrl(), { headers: { "x-api-key": KEY } });
    const closed = new Promise<number>((resolve) => ws.on("close", resolve));
    ws.on("message", (data) => frames.push(JSON.parse(data.toString()) as Record<string, unknown>));
    await new Promise<void>((r) => ws.on("open", () => r()));
    ws.send(
      JSON.stringify({
        action: "subscribe",
        meetings: [{ platform: "google_meet", native_id: "abc-defg-hij" }],
      }),
    );

    await until(() =>
      frames.some(
        (f) => f.type === "meeting.status" && (f.payload as { status: string }).status === "active",
      ),
    );
    expect(frames[0]).toEqual({
      type: "subscribed",
      meetings: [{ platform: "google_meet", native_id: "abc-defg-hij" }],
    });
    const statusFrames = frames.filter((f) => f.type === "meeting.status");
    expect(statusFrames.map((f) => (f.payload as { status: string }).status)).toEqual([
      "joining",
      "awaiting_admission",
      "active",
    ]);
    for (const f of statusFrames) expect(f.meeting).toEqual(meeting);

    expect(frames.find((f) => f.type === "transcript")).toMatchObject({
      meeting,
      pending: [],
      confirmed: [
        {
          segment_id: "dev:1",
          speaker: "Alice",
          text: "Line 1 of the fake meeting.",
          start: 4,
          end: 7,
          completed: true,
        },
      ],
    });
    await until(() => frames.some((f) => f.type === "chat_message"));
    expect(frames.find((f) => f.type === "chat_message")).toMatchObject({
      meeting,
      sender: "Alice",
      text: "chat 3",
    });
    ws.close();
    await closed;
  });
});
