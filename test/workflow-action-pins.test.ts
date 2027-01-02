import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #444: every `uses:` ref under .github/workflows/ is pinned to a full 40-hex commit SHA with
 * a `# vX.Y.Z` comment beside it, but nothing held that convention — a mutable tag or branch
 * ref would merge green and hand CI code execution at a ref an attacker can move, and the
 * release job's publish step runs with contents: write. This gate mirrors
 * test/tools-image-pins.test.ts: it fails the build on any unpinned ref, whether it arrives by
 * pull request or by the hive workflow-applier pushing a workflow diff from outside.
 */

const WORKFLOW_DIR = new URL("../.github/workflows/", import.meta.url);

/** One `uses:` key — a list item (`- uses:`) or a mapping key — with its ref and line position. */
interface ActionRef {
  at: string;
  ref: string;
  comment: string;
}

const WORKFLOWS = readdirSync(WORKFLOW_DIR, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
  .map((entry) => {
    const refs: ActionRef[] = [];
    const lines = readFileSync(new URL(entry.name, WORKFLOW_DIR), "utf8").split("\n");
    lines.forEach((line, index) => {
      const match = /^ *(?:- )?uses: *(\S+)(.*)$/.exec(line);
      if (match)
        refs.push({
          at: `${entry.name}:${index + 1}`,
          ref: match[1] ?? "",
          comment: match[2] ?? "",
        });
    });
    return { name: entry.name, refs };
  });

const REFS = WORKFLOWS.flatMap((workflow) => workflow.refs);

/** The only remote form allowed: owner/repo[/subpath] pinned to a full 40-hex commit SHA. */
const SHA_PIN = /^[\w.-]+(?:\/[\w.-]+)+@[0-9a-f]{40}$/;
/** A docker:// ref is allowed only digest-pinned, like every image under deploy/ and tools/. */
const DOCKER_DIGEST = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;

describe("workflow action pins", () => {
  it("finds the known workflow files", () => {
    // Guards the discovery itself: an empty or mis-globbed list would pass vacuously, and a new
    // workflow file joins this set in the same change that adds it.
    expect(WORKFLOWS.map((workflow) => workflow.name).sort()).toEqual([
      "ai-credit-check.yml",
      "ci-rerun-request.yml",
      "ci.yml",
      "hive-workflow-applier.yml",
      "mutation.yml",
      "parakeet-bench.yml",
      "parakeet-tools.yml",
      "quorum-cert-expiry.yml",
      "quorum-image-pin-freshness.yml",
      "quorum-join-probe.yml",
      "quorum-kubectl-tag.yml",
      "quorum-scan-vexa.yml",
      "release.yml",
      "selfhost-smoke.yml",
    ]);
  });

  it("extracts at least one uses: ref from every workflow file", () => {
    for (const workflow of WORKFLOWS) expect(workflow.refs, workflow.name).not.toHaveLength(0);
  });

  it("pins every uses: ref to a full commit SHA, a digest, or a local path", () => {
    for (const { at, ref } of REFS) {
      const pinned = ref.startsWith("./") || DOCKER_DIGEST.test(ref) || SHA_PIN.test(ref);
      expect(pinned, `${at} (${ref})`).toBe(true);
    }
  });

  it("keeps the readable version comment beside every SHA pin", () => {
    for (const { at, ref, comment } of REFS) {
      if (!SHA_PIN.test(ref)) continue;
      // hivecommons/infra tags no releases: its reusable workflows are pinned to a commit of main.
      if (ref.startsWith("hivecommons/infra/")) {
        expect(comment, `${at} (${ref})`).toMatch(/#\s*main\b/);
        continue;
      }
      expect(comment, `${at} (${ref})`).toMatch(/#\s*(?:pinned\s+)?v\d+\.\d+\.\d+/);
    }
  });
});
