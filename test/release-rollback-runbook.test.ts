import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #352: a hive runs the bundle baked into its image, so the standalone
 * reinstall steps do not roll it back. These checks keep the hive controls
 * the rollback runbook names: the image pin, the per-hive override (and its
 * env twin), the fleet-wide pin move, and the reminder to drop the override.
 */

const runbook = readFileSync(new URL("../runbooks/release-rollback.md", import.meta.url), "utf8");
const start = runbook.indexOf("## Contain on a hive");
const section = start === -1 ? "" : runbook.slice(start, runbook.indexOf("\n## ", start + 1));

describe("release rollback runbook on a hive", () => {
  it("has a 'Contain on a hive' section", () => {
    expect(start).toBeGreaterThan(-1);
  });

  it.each([
    "/usr/local/lib/quorum/quorum.mjs",
    "`meetings.quorum.binary`",
    "`HIVE_MEETINGS_QUORUM_BINARY`",
    "`QUORUM_VERSION`",
    "`QUORUM_SHA256`",
    "`QUORUM_DAVEY_VERSION`",
    "**Remove the override**",
  ])("names %s", (needle) => {
    expect(section).toContain(needle);
  });
});
