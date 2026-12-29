import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The completeness gate (#239) is what keeps tools/ modules from going untested, and CI only
 * ever runs it against a tree that passes. These tests drive it as a child process against
 * fixture trees, so that its failure modes are pinned too (#426).
 */
const SCRIPT = fileURLToPath(new URL("../scripts/check-tools-test-coverage.mjs", import.meta.url));
const run = promisify(execFile);

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// The script's allowlisted modules must exist in a fixture, or their entries read as stale.
const ALLOWLISTED: Record<string, string> = {
  "tools/betty-sim/src/runtime.js": "",
  "tools/parakeet/src/engines.js": "",
  "tools/parakeet/bench-http.js": "",
  "tools/parakeet/make-fixture.js": "",
  "tools/parakeet/score.js": "",
  "tools/parakeet/server.js": "",
  "tools/parakeet/fetch-models.sh": "",
  "tools/smart-turn/fetch-model.sh": "",
  "tools/betty-sim/scripts/run-realistic.sh": "",
};

/** A fixture root holding `files` (path -> text) on top of the allowlisted modules. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "quorum-tools-gate-"));
  dirs.push(root);
  for (const tool of ["betty-sim", "parakeet", "smart-turn"]) {
    mkdirSync(join(root, "tools", tool, "src"), { recursive: true });
    mkdirSync(join(root, "tools", tool, "test"), { recursive: true });
  }
  for (const [path, text] of Object.entries({ ...ALLOWLISTED, ...files })) {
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

/** The gate's outcome for one betty-sim module `dsp.js` and one test file holding `testText`. */
function gateDsp(testText: string): Promise<Outcome> {
  const root = fixture({
    "tools/betty-sim/src/dsp.js": "",
    "tools/betty-sim/test/a.test.js": testText,
  });
  return invoke("--root", root, "betty-sim");
}

describe("scripts/check-tools-test-coverage.mjs", () => {
  it("fails and lists a module that no test imports", async () => {
    const outcome = await gateDsp("");
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("tools/betty-sim/src/dsp.js");
  });

  it.each([
    ["a static import", 'import { a } from "../src/dsp.js";\n'],
    ["a multi-line import", 'import {\n  a,\n  b,\n} from "../src/dsp.js";\n'],
    ["a side-effect import", 'import "../src/dsp.js";\n'],
    ["a re-export", 'export * from "../src/dsp.js";\n'],
    ["a dynamic import", 'const dsp = await import("../src/dsp.js");\n'],
  ])("accepts a module reached by %s", async (_label, testText) => {
    const outcome = await gateDsp(testText);
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("1 tools/ module(s) tested");
  });

  it.each([
    ["a comment", "// dsp.js is covered elsewhere\n"],
    ["a commented-out import", '// import { a } from "../src/dsp.js";\n'],
    ["a commented-out dynamic import", '// await import("../src/dsp.js");\n'],
    ["a string", 'const name = "../src/dsp.js";\n'],
    ["an import of a longer name", 'import { a } from "../src/fast-dsp.js";\n'],
    ["an import of a same-named file elsewhere", 'import { a } from "./dsp.js";\n'],
  ])("does not count %s as an import", async (_label, testText) => {
    const outcome = await gateDsp(testText);
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("tools/betty-sim/src/dsp.js");
  });

  it.each(["import score\n", "from score import main\n"])(
    "accepts a Python module reached by %j",
    async (testText) => {
      const root = fixture({
        "tools/smart-turn/score.py": "",
        "tools/smart-turn/test/test_score.py": testText,
      });
      const outcome = await invoke("--root", root, "smart-turn");
      expect(outcome.code).toBe(0);
    },
  );

  it("fails on a Python module that no test imports", async () => {
    const root = fixture({ "tools/smart-turn/score.py": "" });
    const outcome = await invoke("--root", root, "smart-turn");
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("tools/smart-turn/score.py");
  });

  it.each([
    ["a top-level script", "tools/smart-turn/prepare.sh"],
    ["a script in a directory no tool configures", "tools/smart-turn/a/b/prepare.sh"],
  ])("fails on %s that no test names (#435)", async (_label, script) => {
    const outcome = await invoke("--root", fixture({ [script]: "" }), "smart-turn");
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain(script);
  });

  it.each([
    ["a path component", 'SCRIPT = os.path.join(TOOL, "fixture", "prepare.sh")\n', 0],
    ["a relative path", 'const script = "../fixture/prepare.sh";\n', 0],
    ["a Python comment", '# runs "prepare.sh"\n', 1],
    ["a JavaScript comment", '// runs "prepare.sh"\n', 1],
    ["prose", '"""Tests for prepare.sh, run by hand."""\n', 1],
    ["a longer name", 'SCRIPT = "re-prepare.sh"\n', 1],
  ])("given a shell script named by %s", async (_label, testText, code) => {
    const root = fixture({
      "tools/smart-turn/fixture/prepare.sh": "",
      "tools/smart-turn/test/test_prepare.py": testText,
    });
    expect((await invoke("--root", root, "smart-turn")).code).toBe(code);
  });

  it("does not ask for tests of shell scripts in test/, dependencies or dot directories", async () => {
    const root = fixture({
      "tools/smart-turn/test/helper.sh": "",
      "tools/smart-turn/node_modules/dep/install.sh": "",
      "tools/smart-turn/.venv/bin/activate.sh": "",
    });
    expect((await invoke("--root", root, "smart-turn")).code).toBe(0);
  });

  it("passes allowlisted modules without a test and counts them", async () => {
    const outcome = await invoke("--root", fixture({}), "betty-sim", "parakeet");
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("0 tools/ module(s) tested, 8 allowlisted");
  });

  it("fails on an allowlist entry whose module is gone", async () => {
    const root = fixture({});
    rmSync(join(root, "tools/betty-sim/src/runtime.js"));
    const outcome = await invoke("--root", root, "betty-sim");
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("allowlist entries whose module no longer exists");
    expect(outcome.stderr).toContain("tools/betty-sim/src/runtime.js");
  });

  it("checks every tool when none is named", async () => {
    const outcome = await invoke("--root", fixture({}));
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("across betty-sim, parakeet, smart-turn");
  });

  it("rejects an unknown tool name", async () => {
    const outcome = await invoke("no-such-tool");
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("unknown tool no-such-tool");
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
    expect(outcome.stdout).toContain("across betty-sim, parakeet, smart-turn");
  });
});
