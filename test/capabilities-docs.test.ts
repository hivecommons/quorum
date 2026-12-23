import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CAPABILITIES, contractCapabilities } from "../src/capabilities.js";
import { loadConfig } from "../src/config.js";

// docs/contract.md's capability table is the hand-written mirror of the `capabilities` object
// GET /healthz serves — the machine-readable table out-of-repo consumers feature-detect with
// (#221). These checks hold the docs to CAPABILITIES in src/capabilities.ts, the way
// mcp-tools-docs.test.ts holds the tool lists to TOOLS, so a capability added, renamed or
// removed there cannot leave the docs naming the wrong set.

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function contractCapabilityRows(): string[] {
  const contract = read("docs/contract.md");
  const start = contract.indexOf("## Capabilities");
  expect(start, "docs/contract.md has no '## Capabilities' section").toBeGreaterThan(-1);
  const end = contract.indexOf("\n## ", start + 1);
  const section = contract.slice(start, end === -1 ? undefined : end);
  return [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1] ?? "").sort();
}

describe("capabilities in the docs and the code", () => {
  it("finds the capabilities src/capabilities.ts serves", () => {
    expect(CAPABILITIES.length).toBeGreaterThan(0);
  });

  it("docs/contract.md has one row per capability in CAPABILITIES", () => {
    expect(
      contractCapabilityRows(),
      "docs/contract.md capability table differs from CAPABILITIES",
    ).toEqual([...CAPABILITIES].sort());
  });

  it("reflects the env vars that gate the features", () => {
    const off = contractCapabilities(loadConfig({}));
    expect(off).toEqual({ barge_in: false, text_segments: false });
    const on = contractCapabilities(
      loadConfig({ QUORUM_BARGE_IN: "true", QUORUM_COMPANION_TEXT_SEGMENTS: "1" }),
    );
    expect(on).toEqual({ barge_in: true, text_segments: true });
  });
});
