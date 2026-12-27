import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #388: this repository's hive-workflow-applier.yml is a copy of hivecommons/hive's, and only
 * hive runs a behaviour test over its "Verify the approval" step — the authorization check
 * between a repository_dispatch payload and a workflow diff marked ready for a maintainer to
 * push. The pin below is that step's sha256, computed over the script dedented the way hive's
 * behaviour test extracts it, so the copy cannot drift from the tested one unnoticed. When it
 * fails because the hive side changed the step, update the pin only after checking that the
 * behaviour test in hivecommons/hive still covers the new script (hivecommons/hive#27131).
 */

const workflow = readFileSync(
  new URL("../.github/workflows/hive-workflow-applier.yml", import.meta.url),
  "utf8",
);

const PINNED_VERIFY_STEP_SHA256 =
  "b43d02c4e05193a92aee2f9b69a89aa3c7c45d1189c4b189a80d511a624078d1";

/**
 * The `run:` script of a named step: the block scalar's lines after `run: |` that are indented
 * deeper than the key, trailing blank lines dropped, dedented by the first line's indentation.
 */
function stepRunScript(name: string): string {
  const lines = workflow.split("\n");
  const step = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  expect(step, `${name} step in hive-workflow-applier.yml`).toBeGreaterThanOrEqual(0);
  const run = lines.findIndex((l, i) => i > step && /^\s*run:\s*\|\s*$/.test(l));
  expect(run, `run: | on the ${name} step`).toBeGreaterThan(step);
  const keyIndent = lines[run]?.match(/^\s*/)?.[0]?.length ?? 0;
  const block: string[] = [];
  for (const line of lines.slice(run + 1)) {
    const indent = line.length - line.trimStart().length;
    if (line.trim() !== "" && indent <= keyIndent) break;
    block.push(line);
  }
  while (block.at(-1)?.trim() === "") block.pop();
  const dedent = (block[0] ?? "").length - (block[0] ?? "").trimStart().length;
  return block.map((l) => (l.trim() === "" ? "" : l.slice(dedent))).join("\n");
}

describe("hive-workflow-applier", () => {
  it("pins the Verify the approval step to the copy hive's behaviour test covers", () => {
    const script = stepRunScript("Verify the approval");
    // Guard the extraction itself: the step verifies the diff hash and the approver's role.
    expect(script).toContain("APPLY_DIFF_SHA256");
    expect(script).toContain("collaborators/${APPLY_APPROVER}/permission");
    expect(createHash("sha256").update(script).digest("hex")).toBe(PINNED_VERIFY_STEP_SHA256);
  });
});
