import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The python:3.12-slim image index, as resolved on Docker Hub. The test cannot reach the
 * registry, so a bump verifies the new digest there and changes it here too (the procedure
 * deploy/lke/README.md documents for the retention image).
 */
const PYTHON_SLIM_DIGEST =
  "sha256:d348349087e79cfc52b4a3eda389c62ff9cee8f71f01cafb9e0f4e3e7eb70c14";

/** Every Dockerfile shipped under tools/, one per tool directory. */
const TOOL_DOCKERFILES = readdirSync(new URL("../tools/", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => new URL(`../tools/${entry.name}/Dockerfile`, import.meta.url))
  .filter((url) => existsSync(url));

describe("tools Dockerfile base-image pins", () => {
  it("finds the smart-turn Dockerfile", () => {
    // Guards the discovery itself: an empty or mis-globbed list would pass vacuously.
    expect(TOOL_DOCKERFILES.map((url) => url.pathname.split("/").slice(-2, -1)[0])).toContain(
      "smart-turn",
    );
  });

  it("digest-pins every FROM line in tools/", () => {
    for (const url of TOOL_DOCKERFILES) {
      const dockerfile = readFileSync(url, "utf8");
      const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1] ?? "");
      expect(froms, url.pathname).not.toHaveLength(0);
      for (const base of froms) expect(base, url.pathname).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
  });

  it("pins python:3.12-slim to the verified digest", () => {
    const dockerfile = readFileSync(
      new URL("../tools/smart-turn/Dockerfile", import.meta.url),
      "utf8",
    );
    expect(dockerfile).toContain(`FROM python:3.12-slim@${PYTHON_SLIM_DIGEST}\n`);
  });
});
