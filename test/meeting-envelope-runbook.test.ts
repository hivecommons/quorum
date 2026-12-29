import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The meeting-envelope runbook records the measurement behind the QUORUM_MAX_MEETINGS default
 * and how to repeat it. It landed with no test reading it — the class #480 filed the
 * certificate-renewal and audio-path runbooks under, which the runbooks completeness gate caught
 * on its first run — so nothing would notice if the scripts, env keys, default or deploy fact it
 * names moved. These checks bind each name to the file that defines it, in both directions.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const runbook = read("../runbooks/meeting-envelope.md");
const config = read("../src/config.ts");
const values = read("../deploy/base/values.yaml");
const pkg = read("../package.json");

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const exists = (path: string): boolean => existsSync(join(repoRoot, path));

describe("meeting-envelope runbook against the tree it names", () => {
  it.each(["scripts/load-meetings.mjs", "scripts/dev-fake-vexa.mjs", "src/meeting.ts"])(
    "names %s, which exists",
    (path) => {
      expect(runbook).toContain(path);
      expect(exists(path), `${path} exists`).toBe(true);
    },
  );

  it("repeats the measurement through the npm script package.json defines", () => {
    expect(runbook).toContain("npm run load:meetings");
    expect(pkg).toContain('"load:meetings": "node scripts/load-meetings.mjs"');
  });

  it("measures the cap and buffer src/config.ts reads", () => {
    for (const key of ["QUORUM_MAX_MEETINGS", "QUORUM_TRANSCRIPT_BUFFER"]) {
      expect(runbook).toContain(key);
      expect(config).toContain(key);
    }
  });

  it("states the default the configuration ships", () => {
    expect(runbook).toContain("default 20");
    expect(config).toContain("maxMeetings: 20");
  });

  it("names the refusal the cap answers with", () => {
    expect(runbook).toContain("rate_limited");
    expect(read("../src/errors.ts")).toContain("rate_limited");
  });

  it("sizes against the bot admission deploy/base/values.yaml sets", () => {
    const admitted = runbook.match(/admits (\d+) at once/)?.[1];
    expect(admitted, "an admission count in the runbook").toBeTruthy();
    expect(values).toContain(`maxConcurrentBots: ${admitted}`);
  });
});
