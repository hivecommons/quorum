import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Renders the deploy overlays (deploy/base + deploy/<env>) with kubectl's built-in kustomize
 * and pins the per-environment facts, so an overlay that stops rendering, or a patch that
 * silently stops applying, fails here instead of drifting (the hand-copy drift this structure
 * replaced: #112, #115, #142). Skipped when kubectl is not installed; CI also renders both
 * overlays in a dedicated job, so a skip never hides a broken overlay from the build.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function kubectlAvailable(): boolean {
  try {
    execFileSync("kubectl", ["version", "--client"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const canRender = kubectlAvailable();

function render(target: string): string {
  return execFileSync("kubectl", ["kustomize", `deploy/${target}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

/** The rendered documents, split on the top-level separator. */
function docs(rendered: string): string[] {
  return rendered
    .split(/^---$/m)
    .map((doc) => doc.trim())
    .filter(Boolean);
}

const kindRe = (kind: string) => new RegExp(`^kind: ${kind}$`, "m");
const nameRe = (name: string) => new RegExp(`^ {2}name: ${name}$`, "m");

/** The single rendered document of a kind/name pair; fails unless exactly one is present. */
function oneDoc(rendered: string, kind: string, name: string): string {
  const found = docs(rendered).filter((doc) => kindRe(kind).test(doc) && nameRe(name).test(doc));
  expect(found, `exactly one ${kind}/${name} in the render`).toHaveLength(1);
  return found[0] ?? "";
}

/** Whether the render carries a document of a kind/name pair. */
function hasDoc(rendered: string, kind: string, name: string): boolean {
  return docs(rendered).some((doc) => kindRe(kind).test(doc) && nameRe(name).test(doc));
}

/** The value of a map field (`selector:`, `matchLabels:`) keyed by app.kubernetes.io/name. */
function nameRef(doc: string, field: string): string {
  const match = doc.match(new RegExp(`${field}:\\n\\s+app\\.kubernetes\\.io/name: (\\S+)\\n`));
  expect(match, `${field} in the rendered doc`).toBeTruthy();
  return match?.[1] ?? "";
}

function replicas(doc: string): string {
  const match = doc.match(/^ {2}replicas: (\d+)$/m);
  expect(match, "replicas in the rendered doc").toBeTruthy();
  return match?.[1] ?? "";
}

function storageClassName(doc: string): string {
  const match = doc.match(/^ {2}storageClassName: (\S+)$/m);
  expect(match, "storageClassName in the rendered doc").toBeTruthy();
  return match?.[1] ?? "";
}

describe.skipIf(!canRender)("deploy overlays render", () => {
  it("renders deploy/base on its own", () => {
    expect(render("base")).toContain("kind: Namespace");
  });
});

describe.skipIf(!canRender)("deploy/hive-oke render", () => {
  const rendered = render("hive-oke");

  it("keeps the live Services on the CPU tiers until the GPU cutover", () => {
    expect(nameRef(oneDoc(rendered, "Service", "vexa-transcription"), "selector")).toBe(
      "vexa-transcription-rt",
    );
    expect(nameRef(oneDoc(rendered, "Service", "vexa-tts"), "selector")).toBe("vexa-tts");
  });

  it("runs both CPU fallback tiers and two GPU realtime replicas", () => {
    expect(oneDoc(rendered, "Deployment", "vexa-transcription-rt")).toBeTruthy();
    expect(oneDoc(rendered, "Deployment", "vexa-tts")).toBeTruthy();
    expect(replicas(oneDoc(rendered, "Deployment", "vexa-transcription-rt-gpu"))).toBe("2");
  });

  it("pins the batch tier to amd64 and versitygw to oci-bv", () => {
    const batch = oneDoc(rendered, "Deployment", "vexa-transcription");
    expect(batch).toContain("kubernetes.io/arch: amd64");
    const pvc = oneDoc(rendered, "PersistentVolumeClaim", "versitygw-data");
    expect(storageClassName(pvc)).toBe("oci-bv");
  });

  it("keeps the base LimitRange ceiling and no public exposure", () => {
    expect(oneDoc(rendered, "LimitRange", "meetings-defaults")).toContain("memory: 6Gi");
    expect(rendered).not.toContain("kind: Ingress");
    const gatewayPolicy = oneDoc(rendered, "NetworkPolicy", "vexa-gateway-ingress");
    expect(gatewayPolicy).not.toContain("ingress-nginx");
  });

  it("carries no certificate issuer or solver policy", () => {
    expect(rendered).not.toMatch(kindRe("Issuer"));
    expect(rendered).not.toContain("acme.cert-manager.io/http01-solver");
  });
});

describe.skipIf(!canRender)("deploy/lke render", () => {
  const rendered = render("lke");

  it("serves live traffic from the GPU tiers", () => {
    expect(nameRef(oneDoc(rendered, "Service", "vexa-transcription"), "selector")).toBe(
      "vexa-transcription-rt-gpu",
    );
    expect(nameRef(oneDoc(rendered, "Service", "vexa-tts"), "selector")).toBe("vexa-tts-gpu");
    expect(replicas(oneDoc(rendered, "Deployment", "vexa-transcription-rt-gpu"))).toBe("1");
  });

  it("carries no CPU fallback tiers (only the GPU deployments and the shared Services)", () => {
    expect(hasDoc(rendered, "Deployment", "vexa-transcription-rt")).toBe(false);
    expect(hasDoc(rendered, "Deployment", "vexa-tts")).toBe(false);
  });

  it("claims the one GPU once, and replaces its holder instead of surging", () => {
    expect(oneDoc(rendered, "Deployment", "vexa-tts-gpu")).not.toContain("nvidia.com/gpu:");
    const rt = oneDoc(rendered, "Deployment", "vexa-transcription-rt-gpu");
    expect(rt).toContain("nvidia.com/gpu: 1");
    expect(rt).toMatch(/strategy:\n\s+type: Recreate/);
  });

  it("raises the LimitRange ceiling, admits ingress-nginx, uses linode storage", () => {
    expect(oneDoc(rendered, "LimitRange", "meetings-defaults")).toContain("memory: 10Gi");
    expect(oneDoc(rendered, "NetworkPolicy", "vexa-gateway-ingress")).toContain(
      "kubernetes.io/metadata.name: ingress-nginx",
    );
    expect(storageClassName(oneDoc(rendered, "PersistentVolumeClaim", "versitygw-data"))).toBe(
      "linode-block-storage",
    );
  });

  it("adds the public endpoints and the retention sweeper", () => {
    expect(oneDoc(rendered, "Ingress", "meetings-gw")).toContain("kind: Ingress");
    expect(oneDoc(rendered, "CronJob", "meetings-retention")).toContain("kind: CronJob");
  });

  it("issues every public certificate through the namespaced Issuer's ClusterIP solver", () => {
    const issuer = oneDoc(rendered, "Issuer", "meetings-letsencrypt");
    expect(issuer).toContain("ingressClassName: nginx");
    expect(issuer).toContain("serviceType: ClusterIP");
    for (const name of ["meetings-gw", "meetings-stt", "meetings-tts"]) {
      expect(oneDoc(rendered, "Ingress", name)).toContain(
        "cert-manager.io/issuer: meetings-letsencrypt",
      );
    }
    expect(rendered).not.toContain("cert-manager.io/cluster-issuer");
  });

  it("admits only ingress-nginx to the certificate solver pods", () => {
    const policy = oneDoc(rendered, "NetworkPolicy", "meetings-acme-solver-ingress");
    expect(policy).toMatch(/matchLabels:\n\s+acme\.cert-manager\.io\/http01-solver: "true"/);
    expect(policy.match(/namespaceSelector:/g)).toHaveLength(1);
    expect(policy).toContain("kubernetes.io/metadata.name: ingress-nginx");
    expect(policy).toContain("port: 8089");
  });
});
