import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The hive-mx image, as built from hivecommons/hive src/Dockerfile.mx by its docker.yml
 * (build-mx, merge-mx). The test cannot reach the registry, so a bump verifies the new
 * digest there and changes it here, in hive-mx.yaml and in the README table too.
 */
const HIVE_MX_IMAGE =
  "ghcr.io/hivecommons/hive-mx:c501542@sha256:18d17c7ee20cae230af4f9220a18444c3401f0520260a9f02675c4059c8a282a";
/**
 * The alpine/kubectl image index, as resolved on Docker Hub (kubectl plus busybox;
 * registry.k8s.io/kubectl has no shell).
 */
const KUBECTL_IMAGE =
  "docker.io/alpine/kubectl:1.34.2@sha256:96a7d245a74d461925a56e3024d2f027c2a7a822b3e9e0117ec558db42de9c35";

/** Every `image:` value in one manifest. */
function images(text: string): string[] {
  return [...text.matchAll(/^\s*image:\s*(\S+)\s*$/gm)].map((m) => m[1] ?? "");
}

const mail = new URL("../deploy/hive-oke/mail/", import.meta.url);

describe("deploy/hive-oke/mail pins", () => {
  it("pins hive-mx to the verified digest", () => {
    const manifest = readFileSync(new URL("hive-mx.yaml", mail), "utf8");
    expect(images(manifest)).toEqual([HIVE_MX_IMAGE]);
  });

  it("pins the tls-sync CronJob image to the verified digest", () => {
    const manifest = readFileSync(new URL("tls-sync.yaml", mail), "utf8");
    expect(images(manifest)).toEqual([KUBECTL_IMAGE]);
  });

  it("carries no floating image tag in any mail manifest", () => {
    const manifests = readdirSync(mail).filter((name) => name.endsWith(".yaml"));
    expect(manifests.length).toBeGreaterThan(0);
    for (const name of manifests) {
      const text = readFileSync(new URL(name, mail), "utf8");
      for (const image of images(text)) {
        expect(image, name).toMatch(/^\S+:[^\s@]+@sha256:[0-9a-f]{64}$/);
      }
    }
  });

  it("keeps the README version notes consistent with the manifests", () => {
    const readme = readFileSync(new URL("README.md", mail), "utf8");
    expect(readme).toContain(HIVE_MX_IMAGE);
    expect(readme).toContain(KUBECTL_IMAGE);
  });
});

describe("deploy/hive-oke/mail consistency", () => {
  const manifest = readFileSync(new URL("hive-mx.yaml", mail), "utf8");
  const tlsSync = readFileSync(new URL("tls-sync.yaml", mail), "utf8");
  const install = readFileSync(new URL("install.sh", mail), "utf8");

  it("creates the hive-mx-hub-token Secret the Deployment mounts", () => {
    expect(manifest).toMatch(/^\s*secretName: hive-mx-hub-token\s*$/m);
    // install.sh generates the token once and never prints it; the pod cannot start
    // without the Secret, so the create must precede the apply of the manifest.
    const created = install.search(/create secret generic hive-mx-hub-token\b/);
    expect(created).toBeGreaterThanOrEqual(0);
    expect(install.lastIndexOf('apply -f "$here/hive-mx.yaml"')).toBeGreaterThan(created);
  });

  it("provisions the hive-mx-tls Secret the Deployment mounts", () => {
    expect(manifest).toMatch(/^\s*secretName: hive-mx-tls\s*$/m);
    // The CronJob's script copies the wildcard certificate into Secret $dst...
    expect(tlsSync).toMatch(/\bdst=hive-mx-tls\b/);
    expect(tlsSync).toMatch(/create secret tls "\$dst"/);
    // ...and install.sh seeds that Secret once with a Job made from the same CronJob.
    const cronJob = tlsSync.match(/kind: CronJob\nmetadata:\n {2}name: (\S+)/)?.[1] ?? "";
    expect(cronJob).toBe("hive-mx-tls-sync");
    expect(install).toContain(`--from=cronjob/${cronJob}`);
  });

  it("applies every mail manifest from install.sh", () => {
    const applied = [...install.matchAll(/apply -f "\$here\/([^"]+)"/g)].map((m) => m[1] ?? "");
    const onDisk = readdirSync(mail).filter((name) => name.endsWith(".yaml"));
    expect([...applied].sort()).toEqual([...onDisk].sort());
  });
});
