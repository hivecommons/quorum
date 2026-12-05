import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Packaging guard for RNNoise (QUORUM_NOISE_SUPPRESSION=rnnoise, the Discord default). The release
 * ships one file, so the RNNoise WASM must be inlined into it: a runtime dependency, never left
 * external by scripts/bundle.mjs, imported with a literal specifier esbuild can follow, and the
 * installed module must carry the WASM itself. scripts/smoke.mjs checks the built bundle too.
 */
const PACKAGE = "@shiguredo/rnnoise-wasm";
/** Base64 of the WASM header: "\0asm" and version 1. */
const WASM_BASE64_HEADER = "AGFzbQEAAAAB";

function repoFile(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

describe("RNNoise packaging", () => {
  it("is a pinned runtime dependency in package.json and package-lock.json", () => {
    const pkg = JSON.parse(repoFile("package.json")) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.[PACKAGE]).toBeDefined();
    expect(pkg.optionalDependencies?.[PACKAGE]).toBeUndefined();
    const lock = JSON.parse(repoFile("package-lock.json")) as {
      packages: Record<string, { version?: string; dev?: boolean; optional?: boolean }>;
    };
    const locked = lock.packages[`node_modules/${PACKAGE}`];
    expect(locked?.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(locked?.dev).toBeUndefined();
    expect(locked?.optional).toBeUndefined();
  });

  it("is inlined by the bundle: not external, imported with a literal specifier", () => {
    expect(repoFile("scripts/bundle.mjs")).not.toContain(PACKAGE);
    expect(repoFile("src/discord/noise.ts")).toContain(`import("${PACKAGE}")`);
  });

  it("carries the WASM inside the installed module, so inlining the JS inlines the asset", () => {
    const mod = repoFile(`node_modules/${PACKAGE}/package.json`);
    const main = (JSON.parse(mod) as { exports: { ".": { import: string } } }).exports["."].import;
    const js = repoFile(`node_modules/${PACKAGE}/${main.replace(/^\.\//, "")}`);
    expect(js).toContain(`"${WASM_BASE64_HEADER}`);
    expect(js).toContain("_rnnoise_process_frame");
  });
});
