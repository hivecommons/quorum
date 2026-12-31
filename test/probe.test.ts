import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { parseProbeArgs, PROBE_USAGE, runJoinProbe } from "../src/probe.js";
import { silentLogger } from "../src/log.js";
import { FakeVexa } from "./helpers/fakeVexa.js";
import { tempDir, writeSecret } from "./helpers/harness.js";

const MEET = "https://meet.google.com/abc-defg-hij";
const ZOOM = "https://zoom.us/j/12345678901";

function io(env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    text: () => out.join(""),
    io: {
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      env,
      logger: silentLogger,
    },
  };
}

function keyFile(): string {
  return writeSecret(tempDir(), "vexa-key", "vexa-test-key");
}

function probeArgs(v: FakeVexa, targets: string[], extra: string[] = []): string[] {
  return [
    "probe",
    "--vexa-url",
    v.url,
    "--vexa-key-file",
    keyFile(),
    ...targets.flatMap((t) => ["--target", t]),
    ...extra,
  ];
}

/** Waits until the probe has subscribed n meetings, so broadcast frames cannot be missed. */
async function subscribed(v: FakeVexa, n = 1): Promise<void> {
  await v.waitFor(() => v.subscribeFrames.length >= n);
}

function meeting(platform: string, nativeId: string, id?: number) {
  return { ...(id !== undefined ? { id } : {}), platform, native_id: nativeId };
}

function status(m: unknown, s: string) {
  return { type: "meeting.status", meeting: m, payload: { status: s } };
}

function segment(m: unknown, text = "hello from the probe room") {
  return {
    type: "transcript",
    meeting: m,
    confirmed: [{ segment_id: "s1", speaker: "Alice", text, start: 0, end: 1, completed: true }],
    pending: [],
  };
}

describe("quorum probe", () => {
  it("joins, waits for live and a transcript segment, then leaves and erases", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await subscribed(v);
    // The status frame is routed by platform and native id...
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "active"));
    // ...and the transcript frame only by Vexa's numeric meeting id.
    v.broadcast(segment(meeting("", "", 100)));
    expect(await run).toBe(0);
    expect(t.text()).toContain("probe meet (google_meet): ok - live in");
    expect(t.text()).toContain("first segment in");
    expect(t.text()).toContain("join probe: 1/1 targets ok");
    const paths = v.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain("DELETE /bots/google_meet/abc-defg-hij");
    expect(paths).toContain("DELETE /meetings/google_meet/abc-defg-hij");
    await v.stop();
  });

  it("sends the parsed platform, native id and meeting_url a zoom target needs", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`zoom=${ZOOM}`]), t.io);
    await subscribed(v);
    const join = v.requests.find((r) => r.method === "POST" && r.path === "/bots")?.body as Record<
      string,
      unknown
    >;
    expect(join.platform).toBe("zoom");
    expect(join.native_meeting_id).toBe("12345678901");
    expect(join.meeting_url).toBe(ZOOM);
    expect(join.bot_name).toBe("quorum-join-probe");
    expect(join.recording_enabled).toBe(false);
    // The admission bound is milliseconds, the unit Vexa's waitingRoomTimeout consumes: the
    // default 180 s bound must reach the gateway as 180000, not 180.
    expect(join.automatic_leave).toEqual({ max_wait_for_admission: 180_000 });
    v.broadcast(status(meeting("zoom", "12345678901"), "active"));
    // A standalone transcription_segment frame is transcript evidence too.
    v.broadcast({
      type: "transcription_segment",
      meeting: meeting("zoom", "12345678901"),
      segment_id: "s1",
      speaker: "Alice",
      text: "hello from the probe room",
      start: 0,
      end: 1,
      completed: true,
    });
    expect(await run).toBe(0);
    await v.stop();
  });

  it("probes targets one at a time and reports each", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`, `zoom=${ZOOM}`]), t.io);
    await subscribed(v);
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "active"));
    v.broadcast(segment(meeting("google_meet", "abc-defg-hij")));
    await v.waitFor(
      () => v.requests.filter((r) => r.method === "POST" && r.path === "/bots").length === 2,
    );
    await subscribed(v, 2);
    v.broadcast(status(meeting("zoom", "12345678901"), "active"));
    v.broadcast(segment(meeting("zoom", "12345678901")));
    expect(await run).toBe(0);
    expect(t.text()).toContain("probe meet (google_meet): ok");
    expect(t.text()).toContain("probe zoom (zoom): ok");
    expect(t.text()).toContain("join probe: 2/2 targets ok");
    await v.stop();
  });

  it("fails a target whose bot never goes live within the bound", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`], ["--active-timeout-s", "0.1"]), t.io);
    expect(await run).toBe(1);
    // A custom bound rides the join as milliseconds too: 0.1 s -> 100.
    const join = v.requests.find((r) => r.method === "POST" && r.path === "/bots")?.body as Record<
      string,
      unknown
    >;
    expect(join.automatic_leave).toEqual({ max_wait_for_admission: 100 });
    expect(t.text()).toContain("probe meet (google_meet): FAILED");
    expect(t.text()).toContain("never went live within 0.1s");
    // Even a failed target leaves and erases.
    const paths = v.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain("DELETE /bots/google_meet/abc-defg-hij");
    expect(paths).toContain("DELETE /meetings/google_meet/abc-defg-hij");
    await v.stop();
  });

  it("fails a target whose bot ends before going live", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await subscribed(v);
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "failed"));
    expect(await run).toBe(1);
    expect(t.text()).toContain("the bot ended as failed before going live");
    await v.stop();
  });

  it("fails a live target from which no transcript segment arrives", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`], ["--segment-timeout-s", "0.1"]), t.io);
    await subscribed(v);
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "active"));
    // A segment with no text is not transcript evidence.
    v.broadcast(segment(meeting("google_meet", "abc-defg-hij"), "   "));
    expect(await run).toBe(1);
    expect(t.text()).toContain("no transcript segment within 0.1s");
    await v.stop();
  });

  it("fails a target whose URL is not a meeting URL", async () => {
    const v = new FakeVexa();
    await v.start();
    // No logger here: the default one exercises runProbe's own fallback.
    const out: string[] = [];
    const err: string[] = [];
    const t = {
      out,
      err,
      text: () => out.join(""),
      io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: {} },
    };
    const run = main(probeArgs(v, ["meet=https://example.com/"]), t.io);
    expect(await run).toBe(1);
    expect(t.text()).toContain("probe meet: FAILED - not a meeting URL");
    expect(t.text()).toContain("join probe: 0/1 targets ok");
    await v.stop();
  });

  it("stops a leftover bot and retries the join once on a 409", async () => {
    const v = new FakeVexa();
    let refused = false;
    v.on("POST", /^\/bots$/, () => {
      if (refused) {
        return undefined;
      }
      refused = true;
      return { status: 409, body: { detail: "bot already exists" } };
    });
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await v.waitFor(
      () => v.requests.filter((r) => r.method === "POST" && r.path === "/bots").length === 2,
    );
    await subscribed(v);
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "active"));
    v.broadcast(segment(meeting("google_meet", "abc-defg-hij")));
    expect(await run).toBe(0);
    // The leftover was stopped before the second join.
    const paths = v.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain("DELETE /bots/google_meet/abc-defg-hij");
    expect(t.text()).toContain("join probe: 1/1 targets ok");
    await v.stop();
  });

  it("fails the target with the retry's error when the join after a 409 is refused too", async () => {
    const v = new FakeVexa();
    let joins = 0;
    v.on("POST", /^\/bots$/, () => {
      joins += 1;
      return joins === 1
        ? { status: 409, body: { detail: "bot already exists" } }
        : { status: 500, body: { detail: "no bot capacity" } };
    });
    await v.start();
    const t = io();
    expect(await main(probeArgs(v, [`meet=${MEET}`]), t.io)).toBe(1);
    // One retry only, and the line names why the retry failed rather than the leftover's 409.
    expect(joins).toBe(2);
    expect(t.text()).toContain("no bot capacity");
    expect(t.text()).toContain("join probe: 0/1 targets ok");
    await v.stop();
  });

  it("reports a cleanup failure without failing the probe", async () => {
    const v = new FakeVexa();
    v.on("DELETE", /^\/meetings\//, { status: 500, body: { detail: "boom" } });
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await subscribed(v);
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "active"));
    v.broadcast(segment(meeting("google_meet", "abc-defg-hij")));
    expect(await run).toBe(0);
    expect(t.text()).toContain("cleanup: transcript delete failed");
    await v.stop();
  });

  it("reports a cleanup failure on a failed target's line too", async () => {
    const v = new FakeVexa();
    v.on("DELETE", /^\/meetings\//, { status: 500, body: { detail: "boom" } });
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`], ["--active-timeout-s", "1"]), t.io);
    expect(await run).toBe(1);
    expect(t.text()).toContain("probe meet (google_meet): FAILED");
    // A failed target that could not leave has a stuck bot: the note must reach the reader.
    expect(t.text()).toContain("cleanup: transcript delete failed");
    await v.stop();
  });

  it("reports a bot that could not leave, along with the failed erase", async () => {
    const v = new FakeVexa();
    v.on("DELETE", /^\/bots\//, { status: 500, body: { detail: "boom" } });
    v.on("DELETE", /^\/meetings\//, { status: 500, body: { detail: "boom" } });
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await subscribed(v);
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "active"));
    v.broadcast(segment(meeting("google_meet", "abc-defg-hij")));
    expect(await run).toBe(0);
    // The stuck bot comes first, and the erase failure does not overwrite it.
    expect(t.text()).toMatch(/\(cleanup: leave failed: .+; transcript delete failed: .+\)/);
    await v.stop();
  });

  it("ignores the stopped leftover's ended frames after a 409 retry", async () => {
    const v = new FakeVexa();
    let refused = false;
    v.on("POST", /^\/bots$/, () => {
      if (refused) {
        return undefined;
      }
      refused = true;
      return { status: 409, body: { detail: "bot already exists" } };
    });
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await v.waitFor(
      () => v.requests.filter((r) => r.method === "POST" && r.path === "/bots").length === 2,
    );
    await subscribed(v);
    // The leftover's asynchronous shutdown frames arrive for the same platform and native id...
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "stopping"));
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "completed"));
    // ...yet the retried bot still goes live and passes.
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "active"));
    v.broadcast(segment(meeting("google_meet", "abc-defg-hij")));
    expect(await run).toBe(0);
    expect(t.text()).toContain("join probe: 1/1 targets ok");
    await v.stop();
  });

  it("recovers the live status a dropped connection missed, over REST", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await subscribed(v);
    // The connection drops before the "active" frame is sent; only the REST row knows the bot
    // went live, so the reconnect resync must recover it or the target fails red.
    v.dropSockets();
    const row = v.rows[0];
    if (row) {
      row.status = "active";
    }
    await v.waitFor(() => v.subscribeFrames.length >= 2, 10_000);
    v.broadcast(segment(meeting("google_meet", "abc-defg-hij")));
    expect(await run).toBe(0);
    expect(t.text()).toContain("probe meet (google_meet): ok");
    await v.stop();
  });

  it("names the completion reason when the bot ends before going live", async () => {
    const v = new FakeVexa();
    await v.start();
    const t = io();
    const run = main(probeArgs(v, [`meet=${MEET}`]), t.io);
    await subscribed(v);
    const row = v.rows[0];
    if (row) {
      row.completion_reason = "platform_join_refused";
    }
    v.broadcast(status(meeting("google_meet", "abc-defg-hij"), "failed"));
    expect(await run).toBe(1);
    expect(t.text()).toContain("the bot ended as failed before going live (platform_join_refused)");
    await v.stop();
  });

  it("rejects bad arguments and a missing key file", async () => {
    const v = new FakeVexa();
    await v.start();
    const cases: [string[], string][] = [
      [[], "--vexa-url is required"],
      [["--vexa-url"], "--vexa-url needs a value"],
      [["--vexa-url", "ftp://x", "--vexa-key-file", "k", "--target", `a=${MEET}`], "http(s) URL"],
      [["--vexa-url", v.url], "--vexa-key-file is required"],
      [["--vexu-url", v.url], "unknown option"],
      [["--vexa-url", v.url, "--vexa-key-file", "k"], "at least one --target"],
      [
        ["--vexa-url", v.url, "--vexa-key-file", "k", "--target", "nolabel"],
        "--target needs LABEL=URL",
      ],
      [
        [
          "--vexa-url",
          v.url,
          "--vexa-key-file",
          "k",
          "--target",
          `a=${MEET}`,
          "--active-timeout-s",
          "0",
        ],
        "positive number of seconds",
      ],
      [
        [
          "--vexa-url",
          v.url,
          "--vexa-key-file",
          "k",
          "--target",
          `a=${MEET}`,
          "--segment-timeout-s",
          "1.2.3",
        ],
        "positive number of seconds",
      ],
      [
        ["--vexa-url", v.url, "--vexa-key-file", "/nonexistent", "--target", `a=${MEET}`],
        "cannot be read",
      ],
    ];
    for (const [argv, want] of cases) {
      const t = io();
      expect(await main(["probe", ...argv], t.io)).toBe(2);
      expect(t.err.join("")).toContain(want);
    }
    // The usage error carries the probe usage text.
    const t = io();
    await main(["probe"], t.io);
    expect(t.err.join("")).toContain(PROBE_USAGE);
    await v.stop();
  });

  it("parses targets and bounds", () => {
    const args = parseProbeArgs([
      "--vexa-url",
      "http://127.0.0.1:18056",
      "--vexa-key-file",
      "/k",
      "--target",
      `meet=${MEET}`,
      "--target",
      `zoom=${ZOOM}`,
      "--active-timeout-s",
      "30",
      "--segment-timeout-s",
      "45",
    ]);
    expect(args).not.toHaveProperty("error");
    if (!("error" in args)) {
      expect(args.targets).toEqual([
        { label: "meet", url: MEET },
        { label: "zoom", url: ZOOM },
      ]);
      expect(args.activeTimeoutS).toBe(30);
      expect(args.segmentTimeoutS).toBe(45);
    }
    // Fractions are accepted too, so a bound can be sub-second (tests).
    const frac = parseProbeArgs([
      "--vexa-url",
      "http://127.0.0.1:18056",
      "--vexa-key-file",
      "/k",
      "--target",
      `meet=${MEET}`,
      "--active-timeout-s",
      "0.5",
      "--segment-timeout-s",
      "0.25",
    ]);
    expect(frac).not.toHaveProperty("error");
    if (!("error" in frac)) {
      expect(frac.activeTimeoutS).toBe(0.5);
      expect(frac.segmentTimeoutS).toBe(0.25);
    }
  });

  it("runJoinProbe reports ok:false when a target fails", async () => {
    const v = new FakeVexa();
    await v.start();
    const report = await runJoinProbe({
      baseUrl: v.url,
      apiKey: () => "vexa-test-key",
      targets: [{ label: "meet", url: "https://example.com/" }],
      activeTimeoutMs: 500,
      segmentTimeoutMs: 500,
      log: silentLogger,
    });
    expect(report.ok).toBe(false);
    expect(report.results[0]?.error).toContain("not a meeting URL");
    await v.stop();
  });
});
