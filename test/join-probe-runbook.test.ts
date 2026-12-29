import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const runbook = read("../runbooks/join-probe.md");
const workflow = read("../.github/workflows/quorum-join-probe.yml");

// An unconfigured probe job passes without joining, so the reader of a green run has to be told.
describe("join probe runbook on a green run", () => {
  const at = runbook.indexOf("## Read the run");
  const section = at === -1 ? "" : runbook.slice(at, runbook.indexOf("\n## ", at + 1));

  it("quotes the notice the workflow prints when it skips", () => {
    const notice = "join probe not configured";
    expect(workflow).toContain(`::notice::${notice}`);
    expect(section).toContain(notice);
  });
});

// The workflow probes whichever JOIN_PROBE_<PLATFORM>_URL secrets are set, so one platform is a
// valid standing configuration; full-matrix setup is not a precondition for the guard to exist
// (#473 scopes #406's owner step to the minimum viable probe).
describe("join probe runbook setup scoping", () => {
  const at = runbook.indexOf("## Setup");
  const section = at === -1 ? "" : runbook.slice(at);

  it("scopes the owner setup to the minimum viable standing configuration", () => {
    expect(section).toContain("minimum viable");
    expect(section).toContain("one platform");
  });

  it("names the workflow's real skip condition, not all secrets at once", () => {
    expect(section).toContain("at least one platform URL");
  });
});
