import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/mcp.js";

// docs/contract.md and the README each list the MCP tools by hand. These checks hold both lists
// to TOOLS in src/mcp.ts, so a tool added, renamed or removed there cannot leave either one
// naming the wrong set (#191 had to add chat.edit to the README by hand).

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const toolNames = TOOLS.map((t) => t.name as string).sort();

function contractToolRows(): string[] {
  const contract = read("docs/contract.md");
  const start = contract.indexOf("## 1. Quorum MCP tools");
  expect(start, "docs/contract.md has no '## 1. Quorum MCP tools' section").toBeGreaterThan(-1);
  const end = contract.indexOf("\n## ", start + 1);
  const section = contract.slice(start, end === -1 ? undefined : end);
  return [...section.matchAll(/^\| `([a-z][a-z.]*)` \|/gm)].map((m) => m[1] ?? "").sort();
}

function readmeToolList(): string[] {
  const line =
    read("README.md")
      .split("\n")
      .find((l) => l.includes("Hive is the MCP client") && l.includes("Tools:")) ?? "";
  expect(line, "README.md has no 'Hive is the MCP client ... Tools:' line").not.toBe("");
  const list = line.slice(line.indexOf("Tools:")).split(". Every result")[0] ?? "";
  // Strip parenthetical notes so only the top-level tool names remain.
  let depth = 0;
  let flat = "";
  for (const ch of list) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) flat += ch;
  }
  return [...flat.matchAll(/`([a-z][a-z.]*)`/g)].map((m) => m[1] ?? "").sort();
}

describe("MCP tool lists in the docs", () => {
  it("finds the tools src/mcp.ts serves", () => {
    expect(toolNames.length).toBeGreaterThan(0);
  });

  it("docs/contract.md has one row per tool in TOOLS", () => {
    expect(contractToolRows(), "docs/contract.md section 1 tool table differs from TOOLS").toEqual(
      toolNames,
    );
  });

  it("README.md names exactly the tools in TOOLS", () => {
    expect(readmeToolList(), "README.md 'Tools:' list differs from TOOLS").toEqual(toolNames);
  });
});
