import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #205: the parakeet bench holds the deployed transcription tier's token, so the maintainer's
 * ruling fixes how it may run: by hand, from the default branch, never on a pull request.
 */

const workflow = readFileSync(
  new URL("../.github/workflows/parakeet-bench.yml", import.meta.url),
  "utf8",
);

describe("parakeet-bench workflow", () => {
  it("is triggered by workflow_dispatch only", () => {
    const triggers = /^on:\n((?: .*\n)+)/m.exec(workflow)?.[1];
    expect(triggers).toBe("  workflow_dispatch:\n");
  });

  it("runs only from the default branch", () => {
    expect(workflow).toContain(
      "if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    );
  });

  it("passes the secrets through env, never into a script body", () => {
    const uses = workflow.split("\n").filter((l) => l.includes("${{ secrets."));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line).toMatch(/^ {10}[A-Z_]+: \$\{\{ secrets\.[A-Z_]+ \}\}$/);
    }
    expect(workflow).not.toMatch(
      /set -\w*x|echo[^\n]*\$\{?(TRANSCRIPTION_SERVICE_TOKEN|SERVICE_URL)/,
    );
  });
});
