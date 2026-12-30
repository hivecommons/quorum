import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The python:3.12-slim image index, as resolved on Docker Hub. The test cannot reach the
 * registry, so a bump verifies the new digest there and changes it here too (the procedure
 * deploy/lke/README.md documents for the retention image).
 */
const PYTHON_SLIM_DIGEST =
  "sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76";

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

  it("switches every tools image to a non-root USER", () => {
    // #505: a parsing bug in the sidecar must not land as root. The last USER line wins,
    // so it must name a non-root user (by name or uid) in every tools Dockerfile.
    for (const url of TOOL_DOCKERFILES) {
      const dockerfile = readFileSync(url, "utf8");
      const users = [...dockerfile.matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1] ?? "");
      expect(users, url.pathname).not.toHaveLength(0);
      expect(users.at(-1), url.pathname).not.toMatch(/^(root|0)(:|$)/);
    }
  });
});
