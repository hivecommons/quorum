import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The python:3.12-alpine image index, as resolved on Docker Hub. The test cannot reach the
 * registry, so a bump verifies the new digest there and changes it here too.
 */
const PYTHON_ALPINE_DIGEST =
  "sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc";

describe("deploy/lke retention sweeper pin", () => {
  it("pins python:3.12-alpine to the verified digest", () => {
    const manifest = readFileSync(new URL("../deploy/lke/retention.yaml", import.meta.url), "utf8");
    const images = [...manifest.matchAll(/^\s*image:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    expect(images).toEqual([`docker.io/python:3.12-alpine@${PYTHON_ALPINE_DIGEST}`]);
  });
});
