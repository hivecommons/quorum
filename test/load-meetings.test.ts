import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * runbooks/meeting-envelope.md rests QUORUM_MAX_MEETINGS on scripts/load-meetings.mjs. This runs
 * it at a tiny size, so a change to the contract, the metrics or the dev fake cannot leave the
 * measurement unrunnable (#451).
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "load-meetings.mjs");

// The script reads memory and CPU from /proc.
describe.skipIf(process.platform !== "linux")("meeting load run", () => {
  let dir: string;

  beforeAll(async () => {
    // Under node_modules so the external packages resolve from the bundle.
    const base = join(ROOT, "node_modules", ".load-test");
    mkdirSync(base, { recursive: true });
    dir = mkdtempSync(join(base, "b-"));
    await build({
      entryPoints: [join(ROOT, "src", "bin.ts")],
      outfile: join(dir, "quorum.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      logLevel: "warning",
    });
  }, 60_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("passes below the default cap and above it", async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      SCRIPT,
      ...["--bundle", join(dir, "quorum.mjs")],
      ...["--meetings", "2,21", "--buffer", "20", "--line-ms", "20", "--window-s", "1"],
    ]);

    expect(stdout).toContain("default cap accepts 20 meetings, then rate_limited");
    expect(stdout).toMatch(/^\| 2 \|/m);
    expect(stdout).toMatch(/^\| 21 \|/m);
    expect(stdout).toContain("load: PASS");
  }, 60_000);
});
