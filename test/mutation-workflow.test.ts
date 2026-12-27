import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #390: a job cancelled by its own timeout-minutes reports a cancelled check, which the merge
 * automation counts as a failed context, so the advisory mutation job could hold an approved pull
 * request. The Stryker step is bounded below the job and is continue-on-error, so the job
 * concludes success and says what was not measured.
 */

const workflow = readFileSync(
  new URL("../.github/workflows/mutation.yml", import.meta.url),
  "utf8",
);

function step(name: string): string {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  expect(start, `mutation.yml must define the step "${name}"`).toBeGreaterThanOrEqual(0);
  const end = workflow.indexOf("\n      - ", start + 1);
  return workflow.slice(start, end === -1 ? undefined : end);
}

function minutes(block: string, indent: number): number {
  const match = new RegExp(`^ {${indent}}timeout-minutes: (\\d+)$`, "m").exec(block);
  expect(match, "timeout-minutes must be set").not.toBeNull();
  return Number(match?.[1]);
}

describe("mutation workflow cannot hold a pull request by timing out", () => {
  const stryker = step("Mutate changed source lines");
  const report = step("Report an unmeasured mutation score");

  it("bounds the Stryker step below the job timeout, with room for setup", () => {
    const SETUP_MARGIN_MINUTES = 5;
    const stepMinutes = minutes(stryker, 8);
    expect(stepMinutes).toBeLessThanOrEqual(minutes(workflow, 4) - SETUP_MARGIN_MINUTES);
    expect(report).toContain(`timed out at the ${stepMinutes}-minute step bound`);
  });

  it("lets the job conclude success when the Stryker step fails or times out", () => {
    expect(stryker).toMatch(/^ {8}id: stryker$/m);
    expect(stryker).toMatch(/^ {8}continue-on-error: true$/m);
  });

  it("reports an unmeasured score as a warning without failing the job", () => {
    expect(report).toMatch(
      /^ {8}if: \$\{\{ !cancelled\(\) && steps\.stryker\.outcome == 'failure' \}\}$/m,
    );
    expect(report).toContain("::warning title=Mutation (advisory)::mutation score not measured:");
    expect(report).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(report).not.toMatch(/exit [1-9]/);
  });

  it("runs on pull requests only, so there is no scheduled run to keep strict", () => {
    const triggers = workflow.slice(
      workflow.indexOf("\non:\n"),
      workflow.indexOf("\npermissions:\n"),
    );
    expect(triggers).toMatch(/^ {2}pull_request:$/m);
    expect(triggers).not.toMatch(/^ {2}(schedule|workflow_dispatch|push):/m);
  });
});
