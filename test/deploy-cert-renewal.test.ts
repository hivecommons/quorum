import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * No environment may hold a NodePort Service in `meetings`. The public certificates on LKE renew
 * through a ClusterIP solver instead (test/deploy-render.test.ts checks its Issuer).
 */

const path = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

/** The stub kubectl exits with this once it has the quota, so any other status is a real failure. */
const QUOTA_CAPTURED = 42;

/** Runs install.sh up to its ResourceQuota against a stub kubectl and returns that quota. */
function quota(overlay: string): string {
  const dir = mkdtempSync(join(tmpdir(), "quota-"));
  try {
    const out = join(dir, "quota.yaml");
    const service = (name: string) =>
      `kind: Service\nmetadata: {name: ${name}}\nspec: {selector: {app.kubernetes.io/name: x}}`;
    writeFileSync(
      join(dir, "kubectl"),
      `#!/usr/bin/env bash
case "$*" in
  kustomize*) printf '%s\\n---\\n%s\\n' '${service("vexa-transcription")}' '${service("vexa-tts")}' ;;
  *"apply -f -") cat > '${out}'; exit ${QUOTA_CAPTURED} ;;
  *jsonpath*) echo present ;;
esac
`,
    );
    chmodSync(join(dir, "kubectl"), 0o755);
    const run = spawnSync("bash", [path("deploy/base/install.sh"), path(overlay)], {
      env: { PATH: `${dir}:${process.env.PATH}`, KUBE_CONTEXT: "stub", VEXA_CHART: dir },
      encoding: "utf8",
    });
    expect(run.status, `install.sh failed before its ResourceQuota:\n${run.stderr}`).toBe(
      QUOTA_CAPTURED,
    );
    return readFileSync(out, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("meetings NodePort quota", () => {
  it.each(["deploy/lke", "deploy/hive-oke"])("allows no NodePort Service on %s", (overlay) => {
    expect(quota(overlay)).toContain('services.nodeports: "0"');
  });
});
