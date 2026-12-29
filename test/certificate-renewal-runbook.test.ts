import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The certificate-renewal runbook is the incident procedure for an expired meetings certificate:
 * nothing alerts before it happens, so its kubectl commands are all an operator has mid-incident.
 * They hard-code resource names from deploy/lke — the Issuer, the three cert-bearing Ingresses,
 * the solver's ClusterIP Service type, the issuer-only annotation rule and the meetings-quota
 * ResourceQuota — which test/deploy-render.test.ts pins only on the manifest side: a pull
 * request that renames one of them updates that test while the runbook keeps pointing operators
 * at the old name, and nothing fails (#480). These checks bind each name the runbook depends on
 * to the manifest that defines it, in both directions, so a rename on either side fails here
 * instead of during an incident.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const runbook = read("../runbooks/certificate-renewal.md");
const issuer = read("../deploy/lke/issuer.yaml");
const ingress = read("../deploy/lke/ingress.yaml");
const install = read("../deploy/base/install.sh");

/** The top-level documents of a multi-doc manifest, trimmed. */
const docs = (manifest: string): string[] =>
  manifest
    .split(/^---$/m)
    .map((doc) => doc.trim())
    .filter(Boolean);

/** The Ingresses the runbook's custom-columns command lists, in the order it lists them. */
const listed = runbook.match(/get ingress ((?:[a-z0-9-]+ ){2}[a-z0-9-]+)/)?.[1]?.split(" ") ?? [];

/** The single Ingress document named `name`, if the overlay defines one. */
const ingressDoc = (name: string): string | undefined =>
  docs(ingress).find((doc) => new RegExp(`^ {2}name: ${name}$`, "m").test(doc));

describe("certificate-renewal runbook against the deploy/lke it names", () => {
  it("probes the Issuer by the name the overlay defines", () => {
    expect(runbook).toContain("issuer meetings-letsencrypt");
    expect(issuer).toContain("name: meetings-letsencrypt");
  });

  it("expects the solver Service type the overlay sets", () => {
    expect(runbook).toContain("`ClusterIP`");
    expect(issuer).toContain("serviceType: ClusterIP");
  });

  it("describes the ResourceQuota install.sh creates", () => {
    expect(runbook).toContain("resourcequota meetings-quota");
    expect(install).toContain("name: meetings-quota");
  });

  it("remediates through the overlay's install script", () => {
    expect(runbook).toContain("deploy/lke/install.sh");
  });

  it("lists exactly the Ingresses the overlay defines", () => {
    const defined = docs(ingress)
      .map((doc) => doc.match(/^ {2}name: (\S+)$/m)?.[1])
      .filter((name): name is string => Boolean(name));
    expect([...listed].sort()).toEqual([...defined].sort());
  });

  it.each(listed)("has Ingress %s annotated with the Issuer only", (name) => {
    const doc = ingressDoc(name);
    expect(doc, `an Ingress named ${name} in deploy/lke/ingress.yaml`).toBeTruthy();
    expect(doc).toContain("cert-manager.io/issuer: meetings-letsencrypt");
    // The file-header comment also says no Ingress may carry the annotation; only an actual
    // annotation line (key with a value) breaks the issuer-only rule the runbook checks for.
    expect(doc).not.toMatch(/^\s+cert-manager\.io\/cluster-issuer:/m);
    expect(runbook).toContain("cert-manager.io/cluster-issuer-");
  });
});
