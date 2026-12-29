import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The audio-path release check is a manual step by design: betty-sim refuses to run without
 * --confirm and needs the live testing-betty room, so no workflow can run it and nothing but a
 * test notices when the paths it walks the release-cutter through — the betty-sim harness, the
 * realistic scenario pack, where the scorecard lands, the audio-path sources and the noise modes
 * it switches — move or disappear (#480). Each check binds a name the runbook depends on to the
 * file that defines it, in both directions.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const runbook = read("../runbooks/audio-path-release-check.md");
const bettyReadme = read("../tools/betty-sim/README.md");
const config = read("../src/config.ts");
const script = read("../tools/betty-sim/scripts/run-realistic.sh");

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const exists = (path: string): boolean => existsSync(join(repoRoot, path));

describe("audio-path release-check runbook against the tree it names", () => {
  it.each([
    "tools/betty-sim/bin/betty-sim.js",
    "tools/betty-sim/scripts/run-realistic.sh",
    "tools/betty-sim/scenarios/realistic",
    "src/audio.ts",
    "src/discord",
    "src/discord/noise.ts",
    "src/tts.ts",
    "src/transcribe.ts",
    "runbooks/release-rollback.md",
  ])("names %s, which exists", (path) => {
    expect(runbook).toContain(path);
    expect(exists(path), `${path} exists`).toBe(true);
  });

  it("re-runs a single scenario that exists in the realistic pack", () => {
    const scenario = runbook.match(
      /--scenario (tools\/betty-sim\/scenarios\/realistic\/[\w-]+\.json)/,
    )?.[1];
    expect(scenario, "a --scenario path in the runbook").toBeTruthy();
    expect(exists(scenario ?? ""), `${scenario} exists`).toBe(true);
  });

  it("writes its report where the runbook says the scorecard lands", () => {
    expect(runbook).toContain("/tmp/betty-sim/results/realistic/");
    expect(runbook).toContain("`RESULTS_DIR`");
    expect(script).toContain("RESULTS_DIR");
    expect(script).toContain("/tmp/betty-sim/results/realistic");
    expect(script).toContain("report.md");
  });

  it("switches the noise modes src/config.ts accepts", () => {
    expect(runbook).toContain("QUORUM_NOISE_SUPPRESSION=rnnoise");
    expect(runbook).toContain("`gate`");
    expect(config).toContain("QUORUM_NOISE_SUPPRESSION");
    for (const mode of ["gate", "rnnoise"]) {
      expect(config).toMatch(new RegExp(`v === "${mode}"`));
    }
  });

  it.each(["QUORUM_TRANSCRIBE", "QUORUM_TTS", "QUORUM_NOISE"])(
    "names the %s_* key family src/config.ts defines",
    (family) => {
      expect(runbook).toContain(`${family}_*`);
      expect(config).toMatch(new RegExp(`"${family}_[A-Z_]+"`));
    },
  );

  it("links betty-sim README anchors that exist", () => {
    const anchors = [...runbook.matchAll(/betty-sim\/README\.md#([\w-]+)\)/g)].flatMap(([, a]) =>
      a ? [a] : [],
    );
    expect(anchors.length).toBeGreaterThan(0);
    // GitHub's anchor derivation for the headings the README carries.
    const slugOf = (heading: string): string =>
      heading
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .trim()
        .replace(/\s+/g, "-");
    const slugs = new Set(
      [...bettyReadme.matchAll(/^#+ (.+)$/gm)].flatMap(([, heading]) =>
        heading ? [slugOf(heading)] : [],
      ),
    );
    for (const anchor of anchors) {
      expect(slugs.has(anchor), `#${anchor} in tools/betty-sim/README.md`).toBe(true);
    }
  });
});
