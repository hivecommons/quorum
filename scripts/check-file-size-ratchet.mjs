// File-size ratchet for TypeScript files under src/ (#419). New behaviour kept landing in the
// platform adapters (src/companion/adapter.ts doubled to 1107 lines in a month) and nothing in
// `npm run lint` noticed. This gate runs as that command's last step:
//
//   - a file listed in the baseline is a violation when it grows beyond its recorded line count;
//   - an unlisted file is a violation when it exceeds LIMIT lines.
//
// Shrinking is always allowed. When a listed file is now smaller than its baseline (or no longer
// over LIMIT, or gone), the gate still passes and prints the exact baseline line to edit, so a
// split can lower the ratchet in the same pull request instead of regrowing past it later.
//
// Baseline format: one "<lines> <path>" entry per line, path relative to the repository root;
// blank lines and lines starting with # are ignored. A malformed or duplicate entry fails the
// run outright — a typo must not silently grandfather a file (or un-grandfather one and fail for
// the wrong reason).
//
// Usage: node scripts/check-file-size-ratchet.mjs [root]
//   root defaults to the repository root and is the directory holding src/ and the baseline;
//   the test suite points it at fixture trees. Exit 0 = pass, 1 = ratchet violated, 2 = bad
//   usage (missing src/, missing or malformed baseline).
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT = 800;
const BASELINE = ".file-size-ratchet.txt";

// Warning-only for one release (#419): violations print as warnings and exit 0 until this flag
// is flipped to true after the v0.9.0 release ships, so branches in flight when the gate landed
// are not broken retroactively. FILE_SIZE_RATCHET_ENFORCE=1 enforces early — the test suite
// uses it to pin the failing mode, and it lets the failing mode be trialled before the flip.
const ENFORCE = false;
const enforce = ENFORCE || process.env.FILE_SIZE_RATCHET_ENFORCE === "1";

if (process.argv.length > 3) {
  console.error("usage: node scripts/check-file-size-ratchet.mjs [root]");
  process.exit(2);
}
const root = process.argv[2] ?? repoRoot;

/** Every .ts file under src/, recursively, as root-relative paths in sorted order. */
function sourceFiles(dir, prefix) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...sourceFiles(join(dir, entry.name), path));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(path);
    }
  }
  return files.sort();
}

/** Line count with `wc -l` semantics: the number of newline characters in the file. */
function lineCount(path) {
  return readFileSync(path, "utf8").split("\n").length - 1;
}

/** The baseline as a path -> lines map, plus any malformed- or duplicate-entry problems. */
function parseBaseline(text) {
  const entries = new Map();
  const problems = [];
  text.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const match = /^(\d+)\s+(\S+)$/.exec(line);
    if (!match) {
      problems.push(`${BASELINE}:${index + 1}: malformed entry: ${line}`);
    } else if (entries.has(match[2])) {
      problems.push(`${BASELINE}:${index + 1}: duplicate entry for ${match[2]}`);
    } else {
      entries.set(match[2], Number(match[1]));
    }
  });
  return { entries, problems };
}

const srcDir = join(root, "src");
let files;
try {
  files = sourceFiles(srcDir, "src");
} catch (error) {
  console.error(`no readable src/ directory under ${root} (${error.code ?? error})`);
  process.exit(2);
}

let baselineText;
try {
  baselineText = readFileSync(join(root, BASELINE), "utf8");
} catch {
  console.error(`baseline ${join(root, BASELINE)} not found`);
  process.exit(2);
}

const { entries: baseline, problems } = parseBaseline(baselineText);
if (problems.length) {
  for (const problem of problems) console.error(problem);
  console.error(`${BASELINE} is malformed (expected "<lines> <path>" per line)`);
  process.exit(2);
}

const current = new Map(files.map((path) => [path, lineCount(join(root, path))]));
const violations = [];
for (const [path, lines] of current) {
  if (baseline.has(path)) {
    const base = baseline.get(path);
    if (lines > base) {
      violations.push(
        `${path} has ${lines} lines, over its ratchet baseline of ${base}. ` +
          `Split it or move code out instead of growing it.`,
      );
    } else if (lines <= LIMIT) {
      console.error(
        `notice: ${path} is down to ${lines} lines (limit ${LIMIT}). ` +
          `Remove this line from ${BASELINE}: ${base} ${path}`,
      );
    } else if (lines < base) {
      console.error(
        `notice: ${path} shrank to ${lines} lines. Lower its baseline in ${BASELINE}: ` +
          `change "${base} ${path}" to "${lines} ${path}"`,
      );
    }
  } else if (lines > LIMIT) {
    violations.push(
      `${path} has ${lines} lines, over the ${LIMIT}-line limit for src/ TypeScript files. ` +
        `Split it; new files are not added to ${BASELINE}.`,
    );
  }
}
for (const [path, base] of baseline) {
  if (!current.has(path)) {
    console.error(
      `notice: ${path} no longer exists. Remove this line from ${BASELINE}: ${base} ${path}`,
    );
  }
}

if (violations.length) {
  const label = enforce ? "error" : "warning";
  for (const violation of violations) console.error(`${label}: ${violation}`);
  console.error(
    `file-size ratchet: ${violations.length} violation(s)` +
      (enforce ? "" : " — warning-only until enforcement is switched on (#419)"),
  );
  process.exit(enforce ? 1 : 0);
}

console.log(
  `file-size ratchet: ok (limit ${LIMIT} lines, baseline ${BASELINE}, ` +
    `${current.size} src/ TypeScript file(s) checked)`,
);
