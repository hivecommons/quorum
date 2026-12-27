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
