import { describe, expect, it } from "vitest";
import { ERROR_CODES, QuorumError, errorText, failure, success, toFailure } from "../src/errors.js";

describe("errors", () => {
  it("lists the contract codes", () => {
    expect(ERROR_CODES).toEqual([
      "invalid_argument",
      "not_found",
      "platform_unavailable",
      "blocked",
      "lobby_timeout",
      "not_live",
      "rate_limited",
      "upstream_error",
    ]);
  });

  it("builds result shapes", () => {
    expect(success({ a: 1 })).toEqual({ ok: true, a: 1 });
    expect(failure("blocked", "no")).toEqual({
      ok: false,
      error: { code: "blocked", message: "no" },
    });
    expect(toFailure(new QuorumError("not_live", "x"))).toEqual(failure("not_live", "x"));
    expect(toFailure(new Error("boom"))).toEqual(failure("upstream_error", "boom"));
    expect(toFailure("str")).toEqual(failure("upstream_error", "str"));
  });

  it("never describes an error as an empty string", () => {
    const refused = (addr: string) => new Error(`connect ECONNREFUSED ${addr}`);
    const all = new AggregateError([refused("192.0.2.1:443"), refused("192.0.2.2:443")]);
    expect(all.message).toBe("");
    expect(errorText(all)).toBe(
      "connect ECONNREFUSED 192.0.2.1:443; connect ECONNREFUSED 192.0.2.2:443",
    );
    expect(toFailure(all).error.message).toBe(errorText(all));
    expect(errorText(new AggregateError([refused("a"), refused("a")]))).toBe(
      "connect ECONNREFUSED a",
    );
    expect(errorText(new Error("", { cause: refused("b") }))).toBe("connect ECONNREFUSED b");
    expect(errorText(Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }))).toBe(
      "ECONNREFUSED",
    );
    expect(errorText(new TypeError(""))).toBe("TypeError");
    expect(errorText(Object.assign(new Error(""), { name: "" }))).toBe("unknown error");
    expect(errorText("")).toBe("unknown error");
    expect(errorText(new Error("boom"))).toBe("boom");
  });
});
