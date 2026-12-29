import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The runbooks completeness gate (#480) is what keeps a runbook from landing with no test that
 * reads it, and CI runs it only through the last test here, against a tree that passes. These
 * tests drive it as a child process against fixture trees, so its failure modes are pinned too —
 * the shape of the tools gate's own self-test (#426).
 */
const SCRIPT = fileURLToPath(
  new URL("../scripts/check-runbooks-test-coverage.mjs", import.meta.url),
);
const run = promisify(execFile);

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fixture root holding `files` (path -> text) on top of empty runbooks/ and test/ dirs. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "quorum-runbooks-gate-"));
  dirs.push(root);
  mkdirSync(join(root, "runbooks"));
  mkdirSync(join(root, "test"));
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, text);
  }
  return root;
}

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

async function invoke(...args: string[]): Promise<Outcome> {
  try {
    const { stdout, stderr } = await run(process.execPath, [SCRIPT, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: failure.code ?? -1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

/** The gate's outcome for one runbook `alpha.md` and one test file holding `testText`. */
function gateAlpha(testText: string): Promise<Outcome> {
  return invoke("--root", fixture({ "runbooks/alpha.md": "", "test/a.test.ts": testText }));
}

describe("scripts/check-runbooks-test-coverage.mjs", () => {
  it("fails and lists a runbook that no test names", async () => {
    const outcome = await invoke("--root", fixture({ "runbooks/alpha.md": "" }));
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("runbooks/alpha.md");
  });

  it.each([
    [
      "a URL path",
      'const runbook = readFileSync(new URL("../runbooks/alpha.md", import.meta.url), "utf8");\n',
    ],
    ["a repo-relative path", 'const runbook = read("runbooks/alpha.md");\n'],
    ["a link with an anchor", 'expect(alert.runbook).toBe("runbooks/alpha.md#vexa");\n'],
  ])("accepts a runbook named by %s", async (_label, testText) => {
    const outcome = await gateAlpha(testText);
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("1 runbook(s) tested");
  });

  it.each([
    ["a comment", "// alpha.md is covered elsewhere\n"],
    [
      "a commented-out read",
      '// readFileSync(new URL("../runbooks/alpha.md", import.meta.url));\n',
    ],
    ["unquoted prose", "const note = runbooks/alpha.md;\n"],
    ["a longer name", 'const path = "runbooks/beta-alpha.md";\n'],
  ])("does not count %s as a read", async (_label, testText) => {
    const outcome = await gateAlpha(testText);
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("runbooks/alpha.md");
  });

  it("does not ask for tests of non-markdown files or subdirectories under runbooks/", async () => {
    const root = fixture({
      "runbooks/notes.txt": "",
      "runbooks/sub/inner.md": "",
    });
    const outcome = await invoke("--root", root);
    expect(outcome.code).toBe(0);
  });

  it("rejects --root without a directory", async () => {
    const outcome = await invoke("--root");
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("--root needs a directory");
  });

  it("exits 0 on the repository's own tree", async () => {
    const outcome = await invoke();
    expect(outcome.stderr).toBe("");
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("runbook(s) tested, 0 allowlisted");
  });
});
