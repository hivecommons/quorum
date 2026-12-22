import { afterEach, describe, expect, it } from "vitest";
import { installFatalHandlers, type FatalEvents, type FatalKind } from "../src/fatal.js";
import { addSecret, clearSecrets, createLogger, type Logger } from "../src/log.js";

afterEach(() => clearSecrets());

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: createLogger("error", (l) => lines.push(l)), lines };
}

/** A fake process emitter: records listeners per event so tests can fire them hermetically. */
class FakeEvents {
  private readonly listeners = new Map<string, ((reason: unknown) => void)[]>();

  readonly events: FatalEvents = {
    on: (event, listener) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    },
  };

  emit(event: FatalKind, reason: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(reason);
    }
  }
}

describe("fatal handlers", () => {
  it("logs one redacted error line for an unhandled rejection, then exits non-zero", () => {
    const { logger, lines } = capturingLogger();
    const fake = new FakeEvents();
    const exits: number[] = [];
    addSecret("tok-123456");
    installFatalHandlers(logger, { events: fake.events, exit: (c) => exits.push(c) });
    fake.emit("unhandledRejection", new Error("upstream said tok-123456 is bad"));
    expect(lines.length).toBe(1);
    const line = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(line.level).toBe("error");
    expect(String(line.msg)).toContain("unhandledRejection");
    expect(String(line.reason)).toContain("upstream said [redacted] is bad");
    expect(lines[0]).not.toContain("tok-123456");
    expect(exits).toEqual([1]);
  });

  it("logs one redacted error line for an uncaught exception, then exits non-zero", () => {
    const { logger, lines } = capturingLogger();
    const fake = new FakeEvents();
    const exits: number[] = [];
    installFatalHandlers(logger, { events: fake.events, exit: (c) => exits.push(c) });
    fake.emit("uncaughtException", new Error("kaboom"));
    expect(lines.length).toBe(1);
    const line = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(line.level).toBe("error");
    expect(String(line.msg)).toContain("uncaughtException");
    expect(String(line.reason)).toContain("Error: kaboom");
    expect(exits).toEqual([1]);
  });

  it("stringifies non-Error reasons and errors without a stack", () => {
    const { logger, lines } = capturingLogger();
    const fake = new FakeEvents();
    const exits: number[] = [];
    installFatalHandlers(logger, { events: fake.events, exit: (c) => exits.push(c) });
    fake.emit("unhandledRejection", "just a string");
    const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(String(first.reason)).toBe("just a string");
    const noStack = new Error("no stack");
    delete noStack.stack;
    fake.emit("uncaughtException", noStack);
    const second = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
    expect(String(second.reason)).toBe("Error: no stack");
    expect(exits).toEqual([1, 1]);
  });

  it("defaults to the real process emitter", () => {
    const { logger } = capturingLogger();
    const rejections = process.listeners("unhandledRejection");
    const exceptions = process.listeners("uncaughtException");
    const count = (event: string): number => process.listeners(event).length;
    const dropLast = (event: string): void => {
      const added = process.listeners(event).at(-1);
      if (added) {
        process.off(event, added);
      }
    };
    installFatalHandlers(logger);
    expect(count("unhandledRejection")).toBe(rejections.length + 1);
    expect(count("uncaughtException")).toBe(exceptions.length + 1);
    dropLast("unhandledRejection");
    dropLast("uncaughtException");
    expect(count("unhandledRejection")).toBe(rejections.length);
    expect(count("uncaughtException")).toBe(exceptions.length);
  });
});
