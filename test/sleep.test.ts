import { afterEach, describe, expect, it, vi } from "vitest";
import { waitUpTo } from "../src/sleep.js";

describe("waitUpTo", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns as soon as the work settles and leaves no timer behind", async () => {
    vi.useFakeTimers();
    expect(await waitUpTo(Promise.resolve(), 60_000)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up after the limit when the work never settles", async () => {
    vi.useFakeTimers();
    let done = false;
    const wait = waitUpTo(new Promise(() => undefined), 5_000).then((settled) => {
      expect(settled).toBe(false);
      done = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates a rejection of the work and still clears the timer", async () => {
    vi.useFakeTimers();
    await expect(waitUpTo(Promise.reject(new Error("boom")), 5_000)).rejects.toThrow("boom");
    expect(vi.getTimerCount()).toBe(0);
  });
});
