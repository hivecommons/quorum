// Test-completeness gate for the tools/ sidecars (#239). The vitest coverage gate measures
// src/**/*.ts only, so nothing checked that a logic-bearing module under tools/ has a test at
// all — the class recurred three times (#216, #214, score.py). This script walks each tool's
// logic modules and fails, listing them, when the tool's test/ directory never imports one.
//
// A module counts as tested when a file under tools/<tool>/test/ imports it: for JS by a static
// import, re-export or import() whose relative path resolves to the module (a mention in a
// comment or string does not count), for Python by `import <module>` or
// `from <module> import`. A shell script cannot be imported, so it counts when a test names it in
// a quoted path outside a comment, which is how a test runs one (#435). Deliberately untested
// modules are allowlisted below with the reason — a new allowlist entry is a reviewable decision,
// not a silent gap, and a stale entry (module gone) fails too, so the list cannot rot.
//
// Usage: node scripts/check-tools-test-coverage.mjs [--root <dir>] [tool ...]
// No tool arguments: every tool. --root checks another tree (the self-test's fixtures).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Which directories hold each tool's logic modules, and their language. The "." directories are
// walked flat (top-level files only); "src" directories are walked flat as well, matching how
// the tools lay their modules out. Shell scripts are not configured here: every .sh file of a tool
// is walked, wherever it sits, so a script in a new directory cannot be missed.
const TOOLS = {
  "betty-sim": { dirs: ["src"], extension: ".js" },
  parakeet: { dirs: ["src", "."], extension: ".js" },
  "smart-turn": { dirs: ["."], extension: ".py" },
};

// Deliberately untested modules, each with the reason. Everything else under the directories
// above must be imported by a test.
const ALLOWLIST = {
  // Loads the native sherpa-onnx-node dependency on demand; no test can import it without the
  // native module, which CI never installs (the tools job runs only tests that avoid it).
  "tools/parakeet/src/engines.js": "needs the native sherpa-onnx-node dependency",
  // Loads the real discord.js / @discordjs/voice dependencies on demand.
  "tools/betty-sim/src/runtime.js": "loads the real discord dependencies",
  // The four parakeet top-level scripts are CLI harnesses that run on import (no main() guard)
  // and need a live server, a built dist/ or the native engines; their logic lives in the src/
  // modules they compose, which this gate covers.
  "tools/parakeet/bench-http.js": "CLI harness against a live server and a built dist/",
  "tools/parakeet/make-fixture.js": "CLI harness driving the native Kokoro TTS",
  "tools/parakeet/score.js": "CLI harness spawning real engine child processes",
  "tools/parakeet/server.js": "service entry point loading the native engine",
  // Shell scripts that are gated by running them, or cannot run in CI at all.
  "tools/parakeet/fetch-models.sh": "run by the parakeet-tools and parakeet-bench workflows",
  "tools/smart-turn/fetch-model.sh": "run by the sidecar image build in the ci smart-turn job",
  "tools/betty-sim/scripts/run-realistic.sh": "manual harness, needs a live Discord room",
};

const wanted = process.argv.slice(2);
let repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const rootFlag = wanted.indexOf("--root");
if (rootFlag !== -1) {
  const [, root] = wanted.splice(rootFlag, 2);
  if (!root) {
    console.error("--root needs a directory");
    process.exit(2);
  }
  repoRoot = resolve(root);
}
const toolNames = wanted.length ? wanted : Object.keys(TOOLS);
for (const name of toolNames) {
  if (!TOOLS[name]) {
    console.error(`unknown tool ${name}; known: ${Object.keys(TOOLS).join(", ")}`);
    process.exit(2);
  }
}

/** Every file directly inside `dir` with the tool's extension, as repo-relative paths. */
function modulesIn(tool, dir) {
  const absolute = join(repoRoot, "tools", tool, dir);
  return readdirSync(absolute, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(TOOLS[tool].extension))
    .map((e) => `tools/${tool}/${dir === "." ? "" : `${dir}/`}${e.name}`);
}

/** Every shell script of the tool outside test/, dependencies and dot directories. */
function shellScriptsIn(tool, dir = ".") {
  return readdirSync(join(repoRoot, "tools", tool, dir), { withFileTypes: true }).flatMap((e) => {
    const path = dir === "." ? e.name : `${dir}/${e.name}`;
    if (e.isDirectory()) {
      const skipped = e.name.startsWith(".") || e.name === "node_modules" || path === "test";
      return skipped ? [] : shellScriptsIn(tool, path);
    }
    return e.isFile() && e.name.endsWith(".sh") ? [`tools/${tool}/${path}`] : [];
  });
}

/** The path and text of every file directly under the tool's test/ directory. */
function testFiles(tool) {
  const absolute = join(repoRoot, "tools", tool, "test");
  // Files only: the smart-turn job runs `python -m unittest discover` before this gate, which
  // leaves a test/__pycache__/ directory behind, and readFileSync on it fails with EISDIR.
  return readdirSync(absolute, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const path = join(absolute, e.name);
      return { path, text: readFileSync(path, "utf8") };
    });
}

// The JS forms that load a module, capturing its specifier. Static imports and re-exports must
// start their line, and import() must not sit on a comment line, so commented-out code is not
// counted.
const JS_IMPORTS = [
  /^[ \t]*(?:import\s*|(?:import|export)\b[^'"=();]*?\bfrom\s*)["']([^'"]+)["']/gm,
  /^(?![ \t]*(?:\/[/*]|\*))[^\n]*?\bimport\(\s*["']([^'"]+)["']/gm,
];

/** Does any of the test `files` import the module, or name the script, at repo-relative `path`? */
function references(path, files) {
  if (path.endsWith(".js")) {
    const target = join(repoRoot, path);
    return files.some((file) =>
      JS_IMPORTS.some((pattern) =>
        [...file.text.matchAll(pattern)].some(
          ([, specifier]) =>
            specifier.startsWith(".") && resolve(dirname(file.path), specifier) === target,
        ),
      ),
    );
  }
  if (path.endsWith(".sh")) {
    const name = path.split("/").pop().replaceAll(".", "\\.");
    const pattern = new RegExp(
      `^(?![ \\t]*(?:#|/[/*]|\\*))[^\\n]*["'\`](?:[^"'\`\\n]*/)?${name}["'\`]`,
      "m",
    );
    return files.some((file) => pattern.test(file.text));
  }
  const module = path.split("/").pop().replace(/\.py$/, "");
  const pattern = new RegExp(`\\b(?:from|import)\\s+${module}\\b`);
  return files.some((file) => pattern.test(file.text));
}

const untested = [];
const allowlisted = [];
const seen = new Set();
for (const tool of toolNames) {
  const files = testFiles(tool);
  const modules = TOOLS[tool].dirs.flatMap((dir) => modulesIn(tool, dir));
  for (const path of [...modules, ...shellScriptsIn(tool)]) {
    seen.add(path);
    if (path in ALLOWLIST) {
      allowlisted.push(path);
    } else if (!references(path, files)) {
      untested.push(path);
    }
  }
}

// An allowlist entry is stale when its module disappeared while the tool was checked; entries
// belonging to tools this run skipped were never looked for and do not count.
const staleChecked = Object.keys(ALLOWLIST).filter(
  (path) => toolNames.includes(path.split("/")[1]) && !seen.has(path),
);

if (untested.length) {
  console.error(
    "tools/ modules with no test importing them (for a shell script, naming its path):",
  );
  for (const path of untested) {
    console.error(`  ${path} — add a test under tools/${path.split("/")[1]}/test/ or allowlist it`);
  }
}
if (staleChecked.length) {
  console.error("allowlist entries whose module no longer exists (remove them):");
  for (const path of staleChecked) console.error(`  ${path}`);
}
if (untested.length || staleChecked.length) process.exit(1);

console.log(
  `ok: ${seen.size - allowlisted.length} tools/ module(s) tested, ` +
    `${allowlisted.length} allowlisted, across ${toolNames.join(", ")}`,
);
