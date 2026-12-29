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

  it("records the scheduled-join surface's real status, demand-gated (#457)", () => {
    // The surface shipped named for hive, but hive's Calendar runs its own scheduler
    // and never calls the schedule tools, so no consumer exercises them. The old
    // revisit condition ("now that scheduled join is in use") and #217's "hive re-arms
    // on boot" persistence assumption rested on that adoption; the persistence
    // revisit now rides the second-consumer signal instead.
    expect(roadmap).toMatch(/hive's Calendar runs its own scheduler/);
    expect(roadmap).toMatch(/No consumer exercises the surface today/);
    expect(roadmap).not.toMatch(/now that scheduled join is in use/);
    expect(roadmap).toMatch(/a real consumer scheduling a join/);
    // #217's in-memory default joins the demand-gated deferrals the signal lists.
    expect(roadmap).toMatch(/scheduled-join persistence decision/);
  });

  it("records both Vexa chat gaps as decided (#468)", () => {
    expect(roadmap).toMatch(/Zoom chat is wanted, and arrives with the port/);
    expect(roadmap).toMatch(/a Vexa chat edit route \(\[#468\]/);
    // Upstream's 1.0 tree has a Zoom chat sender, so the gap is a pre-1.0 one.
    for (const page of [readme, read("docs/data-handling.md")]) {
      expect(page).not.toMatch(/Zoom\s+no\s+Vexa\s+serves/);
    }
    // The fork never serves Zoom chat, so no page may say the fork closes every
    // chat gap outside Google Meet.
    for (const page of [readme, roadmap, read("docs/vexa-compatibility.md")]) {
      expect(page).not.toMatch(/in-meeting chat outside Google Meet/);
    }
    // Upstream's 1.0 tree lists Teams too, so upstream's 422 is a pre-1.0 one.
    for (const page of [readme, read("docs/data-handling.md")]) {
      expect(page).not.toMatch(/plain\s+upstream(\s+Vexa)?\s+answers\s+422/);
    }
  });

  it("README qualifies the schedule tools in hive's tool inventory (#457)", () => {
    // The tool list read as load-bearing for hive when nothing exercises it; the
    // inventory now says hive never calls the schedule tools and whom they serve.
    expect(readme).toMatch(/not because hive calls them/);
    expect(readme).toMatch(/no consumer exercises them today/);
  });

  it("records the join-probe deferral with a firing condition (#473)", () => {
    // #406's Option B deferred the probe's setup with its revisit condition
    // ("reopen when dedicated probe accounts exist") tracked nowhere, while the
    // nightly workflow kept skipping with a notice and concluding success. The
    // deferral now has a recorded home and a concrete event that fires it.
    expect(roadmap).toMatch(/## The join probe's standing configuration/);
    expect(roadmap).toMatch(/Vexa 1\.0 port landing in the shared deployment/);
    expect(roadmap).toMatch(/whichever comes first/);
    // Unlike the demand-gated deferrals, this one is event-gated: the port is a
    // drift date on quorum's own calendar, not demand a consumer brings.
    expect(roadmap).toMatch(/does not ride the second-consumer signal/);
    // The owner step the condition fires is scoped to one platform, not the
    // full three-platform matrix #406's Option A implied.
    expect(roadmap).toMatch(/minimum viable probe/);
  });

  it("README's join-probe section says the nightly run joins nothing today (#473)", () => {
    // The section presented the nightly run as the early warning without saying
    // the secrets are unset; a newcomer believed a synthetic guard was running.
    expect(readme).toMatch(/inert by decision/);
    expect(readme).toMatch(/has joined nothing and proves nothing about platforms/);
    expect(readme).toMatch(/The join probe's standing configuration/);
  });
});
