import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The ratchet runs as the last step of `npm run lint` (#419), so a regression in it would break
 * every pull request's CI. These tests drive the script the way CI runs it — as a child process
 * — but against fixture trees small enough to reason about, and pin the warning-period
 * contract: growth and over-limit files exit 0 with a warning until enforcement is switched
 * on, and only FILE_SIZE_RATCHET_ENFORCE=1 (what the eventual flip will set) makes them fail.
 */
const SCRIPT = fileURLToPath(new URL("../scripts/check-file-size-ratchet.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fixture root holding `files` (path -> line count) and the given baseline text. */
function fixture(files: Record<string, number>, baseline: string): string {
  const root = mkdtempSync(join(tmpdir(), "quorum-ratchet-"));
  dirs.push(root);
  for (const [path, lines] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, "line\n".repeat(lines));
  }
  writeFileSync(join(root, ".file-size-ratchet.txt"), baseline);
  return root;
}

/** The script's outcome against `root`, with enforcement forced on or off. */
async function invoke(root: string, enforce = false): Promise<{ code: number; stderr: string }> {
  const env = { ...process.env, FILE_SIZE_RATCHET_ENFORCE: enforce ? "1" : "0" };
  try {
    const { stderr } = await run(process.execPath, [SCRIPT, root], { env });
    return { code: 0, stderr };
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    return { code: failure.code ?? -1, stderr: failure.stderr ?? "" };
  }
}

describe("scripts/check-file-size-ratchet.mjs", () => {
  it("passes, with nothing to say, when every file is at or under its baseline", async () => {
    const root = fixture({ "src/big.ts": 900, "src/small.ts": 10 }, "900 src/big.ts\n");
    const outcome = await invoke(root, true);
    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toBe("");
  });

  it("recurses into subdirectories of src/", async () => {
    const root = fixture({ "src/discord/adapter.ts": 801 }, "");
    const outcome = await invoke(root);
    expect(outcome.stderr).toContain("src/discord/adapter.ts has 801 lines");
  });

  it("warns but exits 0 while a listed file grows past its baseline", async () => {
    const root = fixture({ "src/big.ts": 901 }, "900 src/big.ts\n");
    const outcome = await invoke(root);
    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toContain("over its ratchet baseline of 900");
    expect(outcome.stderr).toContain("warning-only");
  });

  it("fails on the same growth once enforcement is on", async () => {
    const root = fixture({ "src/big.ts": 901 }, "900 src/big.ts\n");
    const outcome = await invoke(root, true);
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("over its ratchet baseline of 900");
  });

  it("warns but exits 0 while an unlisted file passes the limit", async () => {
    const root = fixture({ "src/new.ts": 801 }, "");
    const outcome = await invoke(root);
    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toContain("over the 800-line limit");
    expect(outcome.stderr).toContain("warning-only");
  });

  it("fails on the same over-limit file once enforcement is on", async () => {
    const root = fixture({ "src/new.ts": 801 }, "");
    const outcome = await invoke(root, true);
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("over the 800-line limit");
  });

  it("passes in enforce mode when a listed file shrinks below the limit", async () => {
    const root = fixture({ "src/big.ts": 640 }, "900 src/big.ts\n");
    const outcome = await invoke(root, true);
    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toContain(
      "Remove this line from .file-size-ratchet.txt: 900 src/big.ts",
    );
  });

  it("prints the exact line to lower when a listed file shrinks but stays over the limit", async () => {
    const root = fixture({ "src/big.ts": 850 }, "900 src/big.ts\n");
    const outcome = await invoke(root, true);
    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toContain('change "900 src/big.ts" to "850 src/big.ts"');
  });

  it("passes in enforce mode when a baseline entry's file is gone", async () => {
    const root = fixture({ "src/other.ts": 5 }, "900 src/gone.ts\n");
    const outcome = await invoke(root, true);
    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toContain("src/gone.ts no longer exists");
  });

  it("rejects a malformed baseline entry", async () => {
    const root = fixture({ "src/big.ts": 900 }, "nine-hundred src/big.ts\n");
    const outcome = await invoke(root);
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("malformed entry");
  });

  it("rejects a duplicate baseline entry", async () => {
    const root = fixture({ "src/big.ts": 900 }, "900 src/big.ts\n900 src/big.ts\n");
    const outcome = await invoke(root);
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("duplicate entry");
  });

  it("rejects a root with no src/ directory", async () => {
    const root = fixture({}, "");
    const outcome = await invoke(root);
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("no readable src/ directory");
  });

  it("exits 0 on the repository's own tree (the committed baseline is well-formed)", async () => {
    // Warning-period semantics: growth would still exit 0 here, by design. Once enforcement is
    // flipped on this becomes the guard that the adapters stay at or under their baselines.
    const outcome = await invoke(REPO_ROOT);
    expect(outcome.code).toBe(0);
  });
});
