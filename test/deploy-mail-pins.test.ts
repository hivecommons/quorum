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

describe("deploy/hive-oke/mail pins", () => {
  const mail = new URL("../deploy/hive-oke/mail/", import.meta.url);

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
