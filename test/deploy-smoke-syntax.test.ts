import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The deploy trees an operator smoke-tests by hand mid-incident (runbooks/meeting-degraded.md). */
const DEPLOY_DIRS = [{ dir: "hive-oke" }, { dir: "lke" }];
/** Python heredocs embedded in smoke.sh: the TTS check and the capture_signal setting read. */
const SMOKE_PY_HEREDOCS = 2;
/** A `python3 - <<'PY' … PY` block in smoke.sh; the first capture is the embedded python body. */
const PY_HEREDOC = /<<'PY'.*\n([\s\S]*?)\nPY\n/g;
/** Compiles stdin as a python module without executing it (for the embedded heredoc bodies). */
const PY_COMPILE_STDIN =
  "import sys; compile(sys.stdin.read(), '<smoke.sh python heredoc>', 'exec')";

function deployPath(dir: string, name: string): string {
  return fileURLToPath(new URL(`../deploy/${dir}/${name}`, import.meta.url));
}

/** Runs one parse check; on failure the assertion message carries the command's output. */
function expectPass(label: string, cmd: string, args: string[], input?: string): void {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...(input === undefined ? {} : { input }) });
  expect(r.status, `${label}\n${r.stderr}${r.stdout}`).toBe(0);
}

// The deploy smoke scripts only ever run by hand against a live cluster, so nothing else parses
// them: without these checks a shell or python syntax error would surface for the first time
// mid-incident, in both deploy trees at once (#260).
describe.each(DEPLOY_DIRS)("deploy/$dir smoke scripts parse", ({ dir }) => {
  it("smoke.sh passes bash -n", () => {
    expectPass(`bash -n deploy/${dir}/smoke.sh`, "bash", ["-n", deployPath(dir, "smoke.sh")]);
  });

  it("smoke_api.py compiles under python3", () => {
    expectPass(`python3 -m py_compile deploy/${dir}/smoke_api.py`, "python3", [
      "-m",
      "py_compile",
      deployPath(dir, "smoke_api.py"),
    ]);
  });

  it("compiles every python heredoc embedded in smoke.sh", () => {
    const blocks = [...readFileSync(deployPath(dir, "smoke.sh"), "utf8").matchAll(PY_HEREDOC)].map(
      (m) => m[1] ?? "",
    );
    expect(blocks).toHaveLength(SMOKE_PY_HEREDOCS);
    for (const [i, block] of blocks.entries()) {
      expectPass(
        `python heredoc #${i + 1} in deploy/${dir}/smoke.sh`,
        "python3",
        ["-c", PY_COMPILE_STDIN],
        block,
      );
    }
  });
});
