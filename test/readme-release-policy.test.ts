import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The README's "Release bundle" section carries the release and support policy pinned consumers
// rely on (#242): latest-minor-only support, security fixes as a patch of the latest minor, no
// backports, consumers expected to track. These checks hold that policy — and SECURITY.md's
// pointer to it — in place, so it cannot be deleted or narrowed silently.

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const readme = read("README.md");
const start = readme.indexOf("## Release bundle");
const end = start === -1 ? -1 : readme.indexOf("\n## ", start + 1);
const section = start === -1 || end === -1 ? "" : readme.slice(start, end);
const policyAt = section.indexOf("**Supported versions");
const policy = policyAt === -1 ? "" : section.slice(policyAt);

describe("README release and support policy", () => {
  it("states the policy in the Release bundle section", () => {
    expect(section, "README.md has no '## Release bundle' section").not.toBe("");
    expect(policy, "no '**Supported versions' policy in 'Release bundle' (#242)").not.toBe("");
  });

  it("supports only the latest minor line, without backports", () => {
    expect(policy).toContain("**Only the latest minor line is supported.**");
    expect(policy).toMatch(/backport/);
  });

  it("ships security fixes as a patch of the latest minor", () => {
    expect(policy).toContain("**Security fixes land in a new patch of the latest minor.**");
  });

  it("tells a pinned consumer to upgrade, and where to report", () => {
    expect(policy).toMatch(/upgrad/);
    expect(policy).toContain("[SECURITY.md](SECURITY.md)");
  });

  it("SECURITY.md points pinned consumers at the README policy", () => {
    const security = read("SECURITY.md");
    expect(security).toContain("## Supported Versions");
    expect(security).toContain('[README](README.md) "Release bundle"');
  });
});
