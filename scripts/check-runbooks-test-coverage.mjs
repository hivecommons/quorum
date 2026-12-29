// Test-completeness gate for runbooks/, mirroring scripts/check-tools-test-coverage.mjs (#239).
// The vitest coverage gate measures src/**/*.ts only, and every runbook pinned to the artifacts
// it describes got its test by hand: nothing failed when runbooks/certificate-renewal.md and
// runbooks/audio-path-release-check.md landed with no test reading them, so both could drift
// from the manifests and tools they name (#480). This script walks runbooks/ and fails, listing
// them, when no file under test/ names one.
//
// A runbook counts as tested when a file directly under test/ names its path in a quoted string
// outside a comment — which is how a test reads one, `readFileSync(new URL("../runbooks/<name>
// .md", import.meta.url))` — with an optional #anchor, as the alert-to-runbook links carry. A
// mention in a comment or unquoted prose does not count. Deliberately untested runbooks are
// allowlisted below with the reason — a new allowlist entry is a reviewable decision, not a
// silent gap, and a stale entry (runbook gone) fails too, so the list cannot rot. The list is
// shared by every --root, so an entry also changes test/runbooks-test-coverage.test.ts: its
// fixture trees lack the runbook and read the entry as stale (exit 1), and its "repository's own
// tree" test pins "0 allowlisted". Adding an entry means adding that runbook to the fixtures and
// updating that count.
//
// Usage: node scripts/check-runbooks-test-coverage.mjs [--root <dir>]
// --root checks another tree (the self-test's fixtures). CI runs this gate through
// test/runbooks-test-coverage.test.ts, which runs it against the repository's own tree and pins
// its failure modes; `npm run check:runbooks` runs it directly.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Deliberately untested runbooks, each with the reason. Everything else under runbooks/ must be
// named by a test.
const ALLOWLIST = {};

let repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const wanted = process.argv.slice(2);
const rootFlag = wanted.indexOf("--root");
if (rootFlag !== -1) {
  const [, root] = wanted.splice(rootFlag, 2);
  if (!root) {
    console.error("--root needs a directory");
    process.exit(2);
  }
  repoRoot = resolve(root);
}

/** Every runbook, as repo-relative paths. */
function runbooks() {
  return readdirSync(join(repoRoot, "runbooks"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `runbooks/${entry.name}`);
}

/** The text of every TypeScript file directly under test/, where the runbook tests live. */
function testTexts() {
  const absolute = join(repoRoot, "test");
  return readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => readFileSync(join(absolute, entry.name), "utf8"));
}

// The quoted forms a test names a runbook in: an optional path, the file name, an optional
// #anchor. A line starting a comment does not count, so a mention in a comment cannot pass.
function references(name, texts) {
  const escaped = name.replaceAll(".", "\\.");
  const pattern = new RegExp(
    `^(?![ \\t]*(?:#|/[/*]|\\*))[^\\n]*["'\`](?:[^"'\`\\n]*/)?${escaped}(?:#[\\w-]+)?["'\`]`,
    "m",
  );
  return texts.some((text) => pattern.test(text));
}

const present = runbooks();
const texts = testTexts();
const untested = [];
const allowlisted = [];
for (const path of present) {
  if (path in ALLOWLIST) {
    allowlisted.push(path);
  } else if (!references(path.split("/").pop(), texts)) {
    untested.push(path);
  }
}

// An allowlist entry is stale when its runbook disappeared.
const stale = Object.keys(ALLOWLIST).filter((path) => !present.includes(path));

if (untested.length) {
  console.error("runbooks no test names in a quoted path:");
  for (const path of untested) {
    console.error(`  ${path} — add a test under test/ that reads it, or allowlist it`);
  }
}
if (stale.length) {
  console.error("allowlist entries whose runbook no longer exists (remove them):");
  for (const path of stale) console.error(`  ${path}`);
}
if (untested.length || stale.length) process.exit(1);

console.log(
  `ok: ${present.length - allowlisted.length} runbook(s) tested, ` +
    `${allowlisted.length} allowlisted, under runbooks/`,
);
