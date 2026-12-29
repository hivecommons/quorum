import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #438: upstream's Vexa 1.0 restructure ended the daily sync the #206 upstreaming queue
 * assumed ("an offer that merges collapses at the next daily sync"). The strategy doc now
 * sequences the queue behind the port (hivecommons/hive#27483) and the pages that point at
 * the queue's landing must not promise the dead mechanism. Same doc-guard pattern as
 * test/roadmap-docs.test.ts: hand-maintained claims that code cannot check are pinned by
 * reading the file back.
 */

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

describe("vexa fork strategy doc", () => {
  const doc = read("docs/vexa-fork-strategy.md");

  it("folds the upstreaming queue into the port, naming its tracker", () => {
    expect(doc).toMatch(/folded into the port/);
    expect(doc).toMatch(/hivecommons\/hive#27483/);
  });

  it("records the paused sync instead of assuming it", () => {
    expect(doc).toMatch(/sync has\s+been paused since 2026-12-27/);
  });

  it("does not claim the daily sync collapses merged offers", () => {
    expect(doc).not.toMatch(/collapses at the next daily sync/);
  });
});

describe("roadmap and compatibility pointers", () => {
  it("roadmap does not promise the page shrinks as the standalone queue lands", () => {
    expect(read("docs/roadmap.md")).not.toMatch(/upstreaming queue lands/);
  });

  it("compatibility doc no longer names the queue as what lands the fork-only gaps", () => {
    expect(read("docs/vexa-compatibility.md")).not.toMatch(/until the upstreaming queue/);
  });

  it("README's join-probe section does not present the paused sync as running", () => {
    const readme = read("README.md");
    expect(readme).not.toMatch(/syncs from upstream daily/);
    expect(readme).toMatch(/sync is paused since 2026-12-27/);
  });
});
