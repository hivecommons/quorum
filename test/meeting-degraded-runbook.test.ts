import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The degraded-meeting runbook's Auth section tells an operator, mid-incident, which routes the
 * bearer token guards. It said "every route except /healthz" while src/http.ts also answers
 * /readyz before the bearer check — the runbook's own opening, the contract, the README and the
 * file's header comment all said otherwise (#582) — so an operator could read a tokenless
 * /readyz 200 as evidence the token was fine, or expect a supervisor's readiness probe to fail
 * during a token incident. These checks bind the Auth sentence to the routes src/http.ts
 * actually serves without the bearer, in both directions.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const runbook = read("../runbooks/meeting-degraded.md");
const http = read("../src/http.ts");

const groups = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].map((m) => m[1] ?? "");

describe("degraded-meeting runbook Auth section against src/http.ts", () => {
  it("names exactly the routes http.ts answers before the bearer check", () => {
    const sentence = /Every route except (.+) needs the bearer token/.exec(runbook)?.[1];
    expect(sentence, "an Auth sentence naming the unauthenticated routes").toBeTruthy();
    const named = groups(String(sentence), /`(\/[a-z]+)`/g);

    const bearer = http.indexOf("bearerMatches(req.headers.authorization");
    expect(bearer, "the bearer check in src/http.ts").toBeGreaterThan(-1);
    const served = groups(http.slice(0, bearer), /url\.pathname === "(\/[a-z]+)"/g);

    expect([...new Set(named)].sort()).toEqual([...new Set(served)].sort());
  });

  it("warns that the unauthenticated routes say nothing about the token", () => {
    const auth = runbook.slice(runbook.indexOf("## Auth"), runbook.indexOf("## HTTP listener"));
    expect(auth).toContain("`/readyz` 200 is not evidence the token matches");
  });
});
