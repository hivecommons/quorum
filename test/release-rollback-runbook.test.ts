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

// #584: the drops section stopped at v0.7.5 while v0.8.0 had already become
// the rollback target — #396 was the same defect one release earlier — so an
// operator mid-incident kept settings the bundle silently ignores and lost
// /metrics series their scrape and alert config relied on. The README's
// "ahead of release vX" note is the list of what main carries beyond the
// current release (readme-release-divergence.test.ts holds it against
// src/metrics.ts), so these checks hold the runbook's "Rolling back to vX"
// list to that note: when the note moves to the next release, the runbook
// has to grow a list for it in the same change.
describe("release rollback runbook on the current rollback target", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const readmeLines = readme.split("\n");
  const noteStart = readmeLines.findIndex((line) =>
    line.startsWith("> **This README describes `main`, which is ahead of release "),
  );
  const note: string[] = [];
  if (noteStart !== -1) {
    for (const line of readmeLines.slice(noteStart)) {
      if (line.startsWith("> ") || line === ">") note.push(line);
      else break;
    }
  }
  const release = note[0]?.match(/ahead of release (v[\d.]+)\*\*/)?.[1] ?? "";
  const settings = [...new Set(note.join("\n").match(/QUORUM_[A-Z0-9_]+/g) ?? [])];
  const metricsBullet = note.find((line) => line.startsWith("> - `/metrics`:")) ?? "";
  const noteSeries = [...new Set(metricsBullet.match(/quorum_[a-z0-9_]+/g) ?? [])];

  const dropsAt = runbook.indexOf("## What an older bundle drops");
  const drops = dropsAt === -1 ? "" : runbook.slice(dropsAt, runbook.indexOf("\n## ", dropsAt + 1));
  const blockStart = release === "" ? -1 : drops.indexOf(`Rolling back to ${release}`);
  // The list runs to the next rollback list or the end of the section.
  const after = drops.slice(blockStart + 1);
  const nextList = after.indexOf("\nRolling back to ");
  const nextHeading = after.indexOf("\n## ");
  const blockEnd = Math.min(
    nextList === -1 ? after.length : nextList,
    nextHeading === -1 ? after.length : nextHeading,
  );
  const block = blockStart === -1 ? "" : drops.slice(blockStart, blockStart + 1 + blockEnd);
  const blockSeries = [...new Set(block.match(/quorum_[a-z0-9_]+/g) ?? [])];

  it(`has a 'Rolling back to ${release || "vX"}' list`, () => {
    if (note.length === 0) return; // main matches the release: no note, no list owed
    expect(
      blockStart,
      `the README's divergence note says main is ahead of ${release}, so the runbook needs a "Rolling back to ${release}" list naming what that bundle drops (the #584 class)`,
    ).toBeGreaterThan(-1);
  });

  it.each(settings)("names the setting the bundle ignores: %s", (setting) => {
    if (blockStart === -1) return; // the missing list is reported above
    expect(block).toContain(setting);
  });

  it("lists every /metrics series the bundle lacks, and nothing else", () => {
    if (blockStart === -1 || noteSeries.length === 0) return;
    expect([...blockSeries].sort()).toEqual([...noteSeries].sort());
  });

  it.each([
    // #584: the two consequences the issue calls out by name.
    "silently runs at `info`",
    "live forever",
  ])("names the consequence: %s", (needle) => {
    if (blockStart === -1) return; // the missing list is reported above
    expect(block).toContain(needle);
  });
});
