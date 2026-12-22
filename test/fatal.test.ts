import { afterEach, describe, expect, it } from "vitest";
import { describeError, installProcessErrorHandlers, type FatalProcess } from "../src/fatal.js";
import { addSecret, clearSecrets, createLogger } from "../src/log.js";

afterEach(() => clearSecrets());

/** A process double that captures the installed listeners instead of touching the real one. */
function fakeProcess(): {
  proc: FatalProcess;
  listeners: Map<string, (value: unknown) => void>;
  exits: number[];
} {
  const listeners = new Map<string, (value: unknown) => void>();
  const exits: number[] = [];
  const proc: FatalProcess = {
    on: (event, listener) => listeners.set(event, listener as (value: unknown) => void),
    exit: (code) => {
      exits.push(code);
      throw new Error(`exited ${code}`);
    },
  };
  return { proc, listeners, exits };
}

describe("fatal handlers", () => {
  it("renders errors with their stack and other values as strings", () => {
    const err = new Error("boom");
    expect(describeError(err)).toContain("Error: boom");
    expect(describeError(err)).toContain(err.stack ?? "");
    expect(describeError("plain")).toBe("plain");
    expect(describeError(undefined)).toBe("undefined");
  });

  it("logs one redacted error line per failure and exits non-zero", () => {
    const lines: string[] = [];
    const log = createLogger("error", (l) => lines.push(l));
    const { proc, listeners, exits } = fakeProcess();
    installProcessErrorHandlers(log, proc);

    addSecret("tok-123456");
    expect(() =>
      listeners.get("unhandledRejection")?.(new Error("upstream said tok-123456")),
    ).toThrow("exited 1");
    expect(() => listeners.get("uncaughtException")?.(new Error("second"))).toThrow("exited 1");

    expect(lines.length).toBe(2);
    const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(first).toMatchObject({ level: "error", msg: "uncaught rejection; exiting" });
    expect(String(first.reason)).toContain("Error: upstream said [redacted]");
    expect(String(first.reason)).not.toContain("tok-123456");
    const second = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
    expect(second).toMatchObject({ level: "error", msg: "uncaught exception; exiting" });
    expect(String(second.reason)).toContain("second");
    expect(exits).toEqual([1, 1]);
  });

  it("stringifies non-Error rejection reasons", () => {
    const lines: string[] = [];
    const log = createLogger("error", (l) => lines.push(l));
    const { proc, listeners } = fakeProcess();
    installProcessErrorHandlers(log, proc);
    expect(() => listeners.get("unhandledRejection")?.("just a string")).toThrow("exited 1");
    const line = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(line.reason).toBe("just a string");
  });
});
