import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * cert-manager's HTTP-01 solver needs a NodePort Service per host, which a `services.nodeports: 0`
 * quota refuses, so the public certificates on the LKE service could not renew.
 */

const path = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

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
  *"apply -f -") cat > '${out}'; exit 1 ;;
  *jsonpath*) echo present ;;
esac
`,
    );
    chmodSync(join(dir, "kubectl"), 0o755);
    spawnSync("bash", [path("deploy/base/install.sh"), path(overlay)], {
      env: { PATH: `${dir}:${process.env.PATH}`, KUBE_CONTEXT: "stub", VEXA_CHART: dir },
    });
    return readFileSync(out, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("certificate renewal on the shared meetings service", () => {
  const hosts = readFileSync(path("deploy/lke/ingress.yaml"), "utf8").match(/- hosts: \[.*\]/g);

  it("allows a solver NodePort for every public host on LKE", () => {
    expect(hosts).toHaveLength(3);
    expect(quota("deploy/lke")).toContain(`services.nodeports: "${hosts?.length}"`);
  });

  it("allows none on hive-oke, which has no public ingress", () => {
    expect(quota("deploy/hive-oke")).toContain('services.nodeports: "0"');
  });
});
