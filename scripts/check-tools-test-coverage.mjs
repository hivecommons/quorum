#!/usr/bin/env node
// Test-completeness gate for the tools/ sidecars (#239). vitest's 90% coverage gate measures
// src/ only, so nothing forced a logic module under tools/ to have a test at all — the class
// recurred as #214 (smart-turn), #216 (parakeet) and the untested score.py harness. This
// script walks each tool's logic modules and fails, listing them, when the tool's test/
// directory never imports one. It is deliberately a completeness gate, not a coverage gate:
// no instrumentation, no thresholds, no dependencies, so it runs in the tools CI jobs exactly
// like the unit tests do.
//
// Usage: node scripts/check-tools-test-coverage.mjs [tool ...]   e.g. smart-turn, parakeet
//        node scripts/check-tools-test-coverage.mjs --root DIR  (used by the self-test)
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(join(fileURLToPath(import.meta.url), "..", ".."));

// Which directories of each tool carry logic, relative to the tool root. The top-level
// parakeet scripts are walked too, so a new one cannot land without a test or an explicit
// allowlist entry below.
const WALK = {
  "betty-sim": ["src/*.js"],
  parakeet: ["src/*.js", "*.js"],
  "smart-turn": ["*.py"],
};

// Deliberately untested modules, each with its reason. The list is part of the gate, not an
// escape hatch: an entry whose module is covered by a test, or that names a module the walk
// no longer finds, is itself a failure, so an entry cannot outlive its excuse. Entries for
// tools this run does not check (a filtered run, or a self-test fixture root) are ignored.
const ALLOWLIST = {
  "tools/parakeet/src/engines.js":
    "loads the native sherpa-onnx-node dependency on demand; the tools CI job runs without npm install",
  "tools/parakeet/server.js":
    "CLI entry point that loads the native engine at startup; a thin wrapper over the tested src/service.js",
  "tools/parakeet/make-fixture.js":
    "fixture-generator CLI; needs the Kokoro TTS model (its logic, src/dsp.js and src/phrases.js, is tested)",
  "tools/parakeet/score.js":
    "scorecard CLI; runs each engine in a child process that loads the native model",
  "tools/parakeet/bench-http.js":
    "benchmark CLI; needs a live transcription server and the built quorum client",
  "tools/betty-sim/src/runtime.js":
    "loads the real discord.js/@discordjs/voice dependencies on demand; unit tests must not need them",
};

const globToRegExp = (glob) =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+")}$`);

function listFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(dir, entry.name))
      .sort(); // deterministic module order, so the report and the self-test are stable
  } catch {
    return []; // no such directory: for a test/ dir this means every module is uncovered
  }
}

/**
 * A module is covered when a file in the tool's test/ directory imports it: a JS module by a
 * path ending in its basename (any relative depth works), a Python module by a plain
 * `import x` / `from x import` line, which is how the smart-turn tests reach server.py.
 */
function isCovered(modulePath, testTexts) {
  const base = basename(modulePath);
  if (base.endsWith(".py")) {
    const pattern = new RegExp(`^\\s*(?:from|import)\\s+${base.slice(0, -3)}\\b`, "m");
    return testTexts.some((text) => pattern.test(text));
  }
  return testTexts.some((text) => text.includes(`/${base}`));
}

export function checkTools({ root = REPO_ROOT, tools = Object.keys(WALK), allowlist = ALLOWLIST }) {
  const failures = [];
  let covered = 0;
  let allowlisted = 0;
  const walkedKeys = new Set();

  for (const tool of tools) {
    const patterns = WALK[tool];
    if (!patterns) {
      failures.push(`unknown tool "${tool}" (known: ${Object.keys(WALK).join(", ")})`);
      continue;
    }
    const toolDir = join(root, "tools", tool);
    const testTexts = listFiles(join(toolDir, "test")).map((path) => readFileSync(path, "utf8"));
    const modules = [];
    for (const pattern of patterns) {
      const match = globToRegExp(pattern);
      for (const file of listFiles(
        pattern.includes("/") ? join(toolDir, dirname(pattern)) : toolDir,
      )) {
        const relativeToTool = relative(toolDir, file);
        if (match.test(relativeToTool)) modules.push({ file, relativeToTool });
      }
    }
    for (const { file, relativeToTool } of modules) {
      const key = `tools/${tool}/${relativeToTool}`;
      walkedKeys.add(key);
      if (isCovered(file, testTexts)) {
        covered += 1;
        if (allowlist[key]) {
          failures.push(`${key} is covered by a test — remove its allowlist entry`);
        }
      } else if (allowlist[key]) {
        allowlisted += 1;
      } else {
        failures.push(
          `${key} has no test that imports it — add one under tools/${tool}/test/, ` +
            `or extend the allowlist in scripts/check-tools-test-coverage.mjs with a reason`,
        );
      }
    }
  }

  for (const key of Object.keys(allowlist)) {
    const tool = key.split("/")[1];
    if (tools.includes(tool) && !walkedKeys.has(key)) {
      failures.push(`allowlist entry is stale, the walk finds no such module: ${key}`);
    }
  }

  return { failures, covered, allowlisted };
}

function main() {
  const args = process.argv.slice(2);
  let root = REPO_ROOT;
  const tools = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root") {
      const value = args[(i += 1)];
      if (!value) {
        console.error("tools test-completeness: --root needs a directory");
        process.exitCode = 1;
        return;
      }
      root = resolve(value);
    } else {
      tools.push(args[i]);
    }
  }
  const { failures, covered, allowlisted } = checkTools({
    root,
    tools: tools.length ? tools : undefined,
  });
  if (failures.length) {
    console.error("tools test-completeness: FAIL");
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`tools test-completeness: ${covered} covered, ${allowlisted} allowlisted, 0 missing`);
}

// The self-test imports checkTools directly, so main() must only run as a CLI.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
