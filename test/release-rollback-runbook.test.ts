import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #352: a hive runs the bundle baked into its image, so the standalone
 * reinstall steps do not roll it back. These checks keep the hive controls
 * the rollback runbook names: the image pin, the per-hive override (and its
 * env twin), the fleet-wide pin move, and the reminder to drop the override.
 *
 * #353 review: the hive process hands the quorum child its Discord and
 * meeting service tokens and does not checksum an override binary, so the
 * runbook must send the override below /data/.hive (owner-only, mode 0700),
 * never to a general /data directory that the hive's agent UIDs can write.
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
    // #353 review: the override's placement must stay agent-UID-proof.
    "`/data/.hive/quorum/`",
    "agent UIDs",
    "`0700`",
  ])("names %s", (needle) => {
    expect(section).toContain(needle);
  });

  it("links hive's Dockerfile on its default branch, which is not main", () => {
    expect(section).toContain("https://github.com/hivecommons/hive/blob/HEAD/src/Dockerfile");
  });
});

// A rollback also removes features: the operator has to hear that before switching.
describe("release rollback runbook on what an older bundle drops", () => {
  const at = runbook.indexOf("## What an older bundle drops");
  const drops = at === -1 ? "" : runbook.slice(at, runbook.indexOf("\n## ", at + 1));

  it("comes before the containment steps", () => {
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(runbook.indexOf("## Contain\n"));
  });

  it.each([
    "**No join notice.**",
    "`GET /readyz`",
    "`metrics alert: …`",
    "`QUORUM_TRANSCRIBE_MODEL`",
    "`QUORUM_TTS_MODEL`",
    "`QUORUM_MAX_MEETINGS`",
    "`meeting.schedule`",
  ])("names %s", (needle) => {
    expect(drops).toContain(needle);
  });
});
