import { describe, expect, it } from "vitest";
import { failure, success } from "../src/errors.js";
import { createLogger } from "../src/log.js";
import { logToolCall, meetingIdForLog } from "../src/mcp.js";

function capture(): { lines: Record<string, unknown>[]; log: ReturnType<typeof createLogger> } {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger("debug", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
  return { lines, log };
}

describe("logToolCall", () => {
  it("logs tool, outcome and duration at info on success", () => {
    const { lines, log } = capture();
    logToolCall(log, "say", { ok: true } as never, 12.4);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "info", tool: "say", ok: true, duration_ms: 12 });
    expect(lines[0]).not.toHaveProperty("error_code");
    expect(lines[0]).not.toHaveProperty("meeting_id");
  });

  it("logs the error code at warn on failure, never the message", () => {
    const { lines, log } = capture();
    logToolCall(log, "say", failure("upstream_error", "secret detail"), 3);
    expect(lines[0]).toMatchObject({ level: "warn", ok: false, error_code: "upstream_error" });
    expect(JSON.stringify(lines[0])).not.toContain("secret detail");
  });

  it("collapses client-supplied unknown tool names to keep values bounded", () => {
    const { lines, log } = capture();
    logToolCall(log, "x".repeat(500), failure("invalid_argument", "unknown tool"), 1);
    expect(lines[0]).toMatchObject({ tool: "unknown" });
  });

  it("logs whether say.tone played, since a dropped chime still answers ok", () => {
    const { lines, log } = capture();
    logToolCall(log, "say.tone", success({ played: false }), 1);
    logToolCall(log, "say.tone", failure("not_live", "x"), 1);
    logToolCall(log, "say", success({ played: true }), 1);
    expect(lines[0]).toMatchObject({ tool: "say.tone", ok: true, played: false });
    expect(lines[1]).not.toHaveProperty("played");
    expect(lines[2]).not.toHaveProperty("played");
  });

  it("logs the meeting the call is about when it has one", () => {
    const { lines, log } = capture();
    logToolCall(log, "say", failure("upstream_error", "secret detail"), 3, "m_abc123XYZ");
    expect(lines[0]).toMatchObject({
      tool: "say",
      meeting_id: "m_abc123XYZ",
      error_code: "upstream_error",
    });
  });
});

describe("meetingIdForLog", () => {
  it("takes the meeting_id argument every tool but meeting.join carries", () => {
    expect(meetingIdForLog("say", { meeting_id: "m_abc", text: "hi" }, { ok: true })).toBe("m_abc");
    expect(meetingIdForLog("meeting.leave", { meeting_id: "m_abc" }, { ok: true })).toBe("m_abc");
  });

  it("takes the id meeting.join returned, also on a re-join of a live meeting", () => {
    expect(
      meetingIdForLog(
        "meeting.join",
        { url: "https://meet.google.com/x" },
        success({ meeting_id: "m_abc" }),
      ),
    ).toBe("m_abc");
  });

  it("names no meeting when the call carries none", () => {
    expect(
      meetingIdForLog("meeting.join", { url: "https://e.x" }, failure("upstream_error", "x")),
    ).toBeUndefined();
    expect(meetingIdForLog("say", {}, { ok: true })).toBeUndefined();
    expect(meetingIdForLog("say", undefined, { ok: true })).toBeUndefined();
    expect(meetingIdForLog("say", null, { ok: true })).toBeUndefined();
  });

  it("keeps client-supplied junk out of the log: only well-shaped ids pass", () => {
    expect(meetingIdForLog("say", { meeting_id: "not a quorum id" }, { ok: true })).toBeUndefined();
    expect(meetingIdForLog("say", { meeting_id: "" }, { ok: true })).toBeUndefined();
    expect(meetingIdForLog("say", { meeting_id: "x".repeat(500) }, { ok: true })).toBeUndefined();
    expect(meetingIdForLog("say", { meeting_id: 42 }, { ok: true })).toBeUndefined();
    expect(meetingIdForLog("say", ["m_abc"], { ok: true })).toBeUndefined();
  });
});
