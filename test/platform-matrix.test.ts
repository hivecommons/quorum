import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #248: the release bundle's supported platform matrix — Linux (glibc and musl) on amd64 and
 * arm64 — is a decided promise, so it is written wherever a consumer reads the bundle's
 * requirements. These pins keep it from drifting back to an arch-only, OS-less promise: the
 * README must name Linux next to the Node 22 floor and state the degraded mode on other
 * operating systems, and the release notes the workflow generates must name the same OS.
 */

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function workflowJob(path: string, name: string): string {
  const jobs = read(path).split(/\n(?= {2}[\w-]+:\n)/);
  return jobs.find((job) => job.startsWith(`  ${name}:\n`)) ?? "";
}

describe("Node major matrix", () => {
  const { engines } = JSON.parse(read("package.json")) as { engines: { node: string } };
  const floor = Number(/^>=(\d+)/.exec(engines.node)?.[1]);

  // #461: engines.node has no ceiling, so testing only the floor major hides newer breakage.
  it.each([
    [".github/workflows/ci.yml", "test"],
    [".github/workflows/release.yml", "smoke"],
  ])("%s job '%s' runs the floor major and a newer one", (path, name) => {
    const job = workflowJob(path, name);
    const majors = /\n +node: \[([\d, ]+)\]\n/.exec(job)?.[1]?.split(",").map(Number) ?? [];
    expect(majors).toContain(floor);
    expect(Math.max(...majors)).toBeGreaterThan(floor);
    expect(job).toMatch(/node-version: \$\{\{ matrix\.node \}\}\n/);
  });
});

describe("release bundle platform matrix", () => {
  const readme = read("README.md");

  it("README 'Release bundle' names Linux next to the Node 22.19 floor and the arches", () => {
    // The bundle sentence must name the supported OS, not just Node and the arches (#248).
    expect(readme).toMatch(/one ESM file, Node 22\.19 or later, on Linux amd64 and arm64/);
  });

  it("README states the matrix and the expected degraded mode on other operating systems", () => {
    expect(readme).toMatch(
      /\*\*The supported platform matrix is Linux — glibc and musl — on amd64 and arm64\*\*/,
    );
    expect(readme).toMatch(/macOS, Windows/);
    // A non-Linux consumer must be told the degraded Discord mode is expected (#248).
    expect(readme).toMatch(/outside the matrix that is the expected degraded mode, not a bug/);
  });

  it("README names Linux on the CI smoke-test runners", () => {
    expect(readme).toMatch(/on Linux amd64 and arm64 runners before a release is published/);
  });

  it("release notes and the rollback runbook name the same OS", () => {
    expect(read(".github/workflows/release.yml")).toMatch(
      /Single-file bundle for Node 22\.19 or later on Linux \(glibc and musl\), amd64 and arm64\./,
    );
    expect(read("runbooks/release-rollback.md")).toMatch(
      /smoke-tests on Linux \(amd64 and arm64\)/,
    );
  });
});
