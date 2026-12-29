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

  it("defines the second-consumer signal the deferred decisions wait on (#445)", () => {
    // The deferrals revisit "when a consumer needs it", but quorum collects no usage
    // telemetry, so nothing could observe that demand. #445 defines the signal: a
    // standalone deployment saying so in the tracker or a support thread.
    expect(roadmap).toMatch(/## The second-consumer signal/);
    expect(roadmap).toMatch(/a deployment that says so/);
    // The response: each demand-gated deferral becomes its own roadmap issue when the
    // signal fires — not a re-opened decision, and not implied-pending until then.
    expect(roadmap).toMatch(/declined-until-demand, not implied-pending/);
    expect(roadmap).toMatch(/filed as its own `roadmap`-labelled issue/);
  });

  it("README points a standalone deployer at the tracker for help", () => {
    expect(readme).toMatch(/Standalone and hitting something/);
    expect(readme).toMatch(/second-consumer signal/);
  });
});
