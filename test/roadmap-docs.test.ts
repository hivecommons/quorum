import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #268: docs/roadmap.md is a thin pointer, not a hand-maintained index of forward work. The
 * issue tracker is the source of truth (roadmap-labelled issues as candidates,
 * approved-direction as decided), because hand-maintained indexes in this repo have drifted
 * twice (#195, #221). These pins keep the pointer — and the dropped linkage promise — from
 * regressing.
 */

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

describe("roadmap pointer", () => {
  const roadmap = read("docs/roadmap.md");
  const readme = read("README.md");

  it("points candidates and decided items at tracker queries, not a list in the file", () => {
    expect(roadmap).toMatch(/label%3Aroadmap/);
    expect(roadmap).toMatch(/label%3Aapproved-direction/);
  });

  it("does not reinstate the hand-maintained linkage promise", () => {
    // The pre-#268 text promised "track it as an issue and link it here"; that drifted (#268).
    expect(roadmap).not.toMatch(/link it here/);
  });

  it("says the tracker wins when file and tracker disagree", () => {
    expect(roadmap).toMatch(/the tracker wins/);
  });

  it("README sends forward work to the tracker and tail decisions to roadmap.md", () => {
    expect(readme).toMatch(/Forward work is tracked in \[`roadmap`-labelled issues\]/);
  });
});
