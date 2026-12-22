// Self-test for the tools test-completeness gate, in the spirit of .github/scripts/dco-check.test.sh:
// the gate is CI wiring, so its matching rules are pinned here against fixture trees, and one
// case runs the real CLI against this repository, which must pass (that is the whole point of
// the gate — if the repository itself stops passing, the CI step says so, but this names the
// rule that broke).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkTools } from "./check-tools-test-coverage.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const REPO_ROOT = join(dirname(SCRIPT), "..");

// Builds a fixture root whose tools reuse the real walk patterns (betty-sim: src/*.js,
// smart-turn: *.py), so checkTools exercises its own configuration, not a test-only one.
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "quorum-tools-gate-"));
  const write = (relative, text) => {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  write("tools/betty-sim/src/covered.js", "export const x = 1;\n");
  write("tools/betty-sim/src/missing.js", "export const y = 2;\n");
  write("tools/betty-sim/src/skipped.js", "export const z = 3;\n");
  write("tools/betty-sim/src/shown.js", "export const w = 4;\n");
  write("tools/betty-sim/test/covered.test.js", 'import { x } from "../src/covered.js";\n');
  write("tools/betty-sim/test/shown.test.js", 'import { w } from "../src/shown.js";\n');
  write("tools/smart-turn/one.py", "ONE = 1\n");
  write("tools/smart-turn/two.py", "TWO = 2\n");
  write("tools/smart-turn/test/test_one.py", "from one import ONE\n");
  // Mentions two.py without importing it: a mention is not coverage.
  write("tools/smart-turn/test/test_two.py", "# exercises two.py indirectly\n");
  return root;
}

test("an uncovered module fails, a module imported by a test passes", () => {
  const { failures, covered } = checkTools({
    root: fixtureRoot(),
    tools: ["betty-sim"],
    allowlist: {},
  });
  assert.equal(covered, 2); // covered.js and shown.js; missing.js and skipped.js are not
  assert.deepEqual(failures, [
    "tools/betty-sim/src/missing.js has no test that imports it — add one under " +
      "tools/betty-sim/test/, or extend the allowlist in scripts/check-tools-test-coverage.mjs " +
      "with a reason",
    "tools/betty-sim/src/skipped.js has no test that imports it — add one under " +
      "tools/betty-sim/test/, or extend the allowlist in scripts/check-tools-test-coverage.mjs " +
      "with a reason",
  ]);
});

test("an allowlisted module is excused, but one that is also covered must be removed", () => {
  const { failures, allowlisted } = checkTools({
    root: fixtureRoot(),
    tools: ["betty-sim"],
    allowlist: {
      "tools/betty-sim/src/skipped.js": "deliberate",
      "tools/betty-sim/src/shown.js": "stale excuse",
    },
  });
  assert.equal(allowlisted, 1);
  assert.deepEqual(failures, [
    "tools/betty-sim/src/missing.js has no test that imports it — add one under " +
      "tools/betty-sim/test/, or extend the allowlist in scripts/check-tools-test-coverage.mjs " +
      "with a reason",
    "tools/betty-sim/src/shown.js is covered by a test — remove its allowlist entry",
  ]);
});

test("an allowlist entry naming a module the walk does not find is stale", () => {
  const { failures } = checkTools({
    root: fixtureRoot(),
    tools: ["betty-sim"],
    allowlist: { "tools/betty-sim/src/gone.js": "no longer walked" },
  });
  assert.ok(
    failures.some((failure) =>
      failure.startsWith(
        "allowlist entry is stale, the walk finds no such module: tools/betty-sim/src/gone.js",
      ),
    ),
    failures.join("\n"),
  );
});

test("python modules are covered by an import line, not by a mention", () => {
  const { failures } = checkTools({ root: fixtureRoot(), tools: ["smart-turn"], allowlist: {} });
  assert.deepEqual(failures, [
    "tools/smart-turn/two.py has no test that imports it — add one under tools/smart-turn/test/, " +
      "or extend the allowlist in scripts/check-tools-test-coverage.mjs with a reason",
  ]);
});

test("the tool filter limits the walk and the allowlist checks", () => {
  const { failures } = checkTools({
    root: fixtureRoot(),
    tools: ["smart-turn"],
    allowlist: { "tools/betty-sim/src/missing.js": "another tool's problem" },
  });
  // betty-sim is not checked, so its uncovered module is not reported and its allowlist
  // entry is not stale; only smart-turn's own uncovered module is.
  assert.deepEqual(failures, [
    "tools/smart-turn/two.py has no test that imports it — add one under tools/smart-turn/test/, " +
      "or extend the allowlist in scripts/check-tools-test-coverage.mjs with a reason",
  ]);
});

test("an unknown tool name fails instead of checking nothing", () => {
  const { failures } = checkTools({ root: fixtureRoot(), tools: ["parrot"], allowlist: {} });
  assert.deepEqual(failures, ['unknown tool "parrot" (known: betty-sim, parakeet, smart-turn)']);
});

test("the repository itself passes the gate", () => {
  const run = spawnSync(
    process.execPath,
    [join(dirname(SCRIPT), "check-tools-test-coverage.mjs")],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  assert.equal(
    run.status,
    0,
    `gate failed on the repository itself:\n${run.stdout}\n${run.stderr}`,
  );
  assert.match(run.stdout, /^tools test-completeness: \d+ covered, \d+ allowlisted, 0 missing$/);
});
