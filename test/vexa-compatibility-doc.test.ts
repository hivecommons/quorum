import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { routeOf, VexaClient } from "../src/vexa/client.js";

// docs/vexa-compatibility.md tells a standalone consumer what quorum asks of Vexa, route by
// route (#255). The tables there are hand-maintained; these checks hold them to the routes
// src/vexa/client.ts actually calls and the frames src/vexa/adapter.ts actually routes on, so
// a route or frame added in code cannot leave the page silently stale — the same doc-guard
// pattern as test/mcp-tools-docs.test.ts.

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function docSection(heading: string): string {
  const doc = read("docs/vexa-compatibility.md");
  const start = doc.indexOf(`### ${heading}`);
  expect(start, `docs/vexa-compatibility.md has no '### ${heading}' section`).toBeGreaterThan(-1);
  const ends = [doc.indexOf("\n### ", start + 1), doc.indexOf("\n## ", start + 1)].filter(
    (i) => i !== -1,
  );
  const stop = ends.length > 0 ? Math.min(...ends) : -1;
  return doc.slice(start, stop === -1 ? undefined : stop);
}

/** The backticked first-column cells of a doc section's tables. */
function firstColumn(section: string): string[] {
  return [...section.matchAll(/^\| `([^`]+)`/gm)].map((m) => m[1] ?? "").sort();
}

describe("docs/vexa-compatibility.md", () => {
  it("lists every Vexa REST route the client calls, and nothing else", async () => {
    // Arbitrary ids: routeOf() maps them to the {platform}/{native_id}/{request_id} templates.
    const PLATFORM = "pform";
    const NATIVE = "natid";
    const REQUEST = "reqid";
    const calls: Array<[string, string]> = [];
    const queries: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(url instanceof Request ? url.url : url.toString());
      calls.push([init?.method ?? "GET", u.pathname]);
      if (u.search) queries.push(`${u.pathname}${u.search}`);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const c = new VexaClient({
      baseUrl: "http://vexa",
      apiKey: () => "k",
      timeoutMs: 1000,
      fetchImpl,
    });
    // One call per route-making method. The table is checked against the client's own
    // prototype below, so a method added to VexaClient without a row here fails the test
    // instead of slipping past the doc.
    const routeCalls: Record<string, () => Promise<unknown>> = {
      createBot: () => c.createBot({ platform: PLATFORM, native_meeting_id: NATIVE }),
      stopBot: () => c.stopBot(PLATFORM, NATIVE),
      postChat: () => c.postChat(PLATFORM, NATIVE, "line"),
      chatStatus: () => c.chatStatus(PLATFORM, NATIVE, REQUEST),
      speak: () => c.speak(PLATFORM, NATIVE, "line"),
      speakStatus: () => c.speakStatus(PLATFORM, NATIVE, REQUEST),
      stopSpeaking: () => c.stopSpeaking(PLATFORM, NATIVE),
      deleteMeeting: () => c.deleteMeeting(PLATFORM, NATIVE),
      listBots: () => c.listBots(PLATFORM),
    };
    // Every method on the prototype that is not the constructor, an accessor, or a transport
    // helper (`request`, `send`) must be exercised above.
    const methods = Object.getOwnPropertyNames(VexaClient.prototype).filter((name) => {
      if (name === "constructor" || name === "request" || name === "send") return false;
      return (
        typeof Object.getOwnPropertyDescriptor(VexaClient.prototype, name)?.value === "function"
      );
    });
    expect(methods.sort()).toEqual(Object.keys(routeCalls).sort());
    for (const call of Object.values(routeCalls)) await call();

    const called = [...new Set(calls.map(([m, p]) => `${m} ${routeOf(p)}`))].sort();
    expect(called.length).toBeGreaterThan(0);
    expect(firstColumn(docSection("REST routes"))).toEqual(called);
    // The route table cannot see query strings, but the doc's prose relies on listBots'
    // platform filter and its 100-row cap, so pin them here: a change must revisit the page.
    expect(queries).toEqual([`/bots?platform=${PLATFORM}&limit=100`]);
  });

  it("lists every ws frame the adapter routes on, and nothing else", () => {
    const src = read("src/vexa/adapter.ts");
    const start = src.indexOf("switch (frame.type)");
    expect(start, "src/vexa/adapter.ts has no 'switch (frame.type)'").toBeGreaterThan(-1);
    const stop = src.indexOf("\n  private ", start);
    const body = src.slice(start, stop === -1 ? undefined : stop);
    const cases = [...body.matchAll(/case "([A-Za-z0-9_.]+)":/g)].map((m) => m[1] ?? "");
    const frames = [...new Set(cases)].sort();
    expect(frames.length).toBeGreaterThan(0);
    expect(firstColumn(docSection("The /ws feed"))).toEqual(frames);
  });
});
