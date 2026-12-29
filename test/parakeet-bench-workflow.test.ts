import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #205: the parakeet bench holds the deployed transcription tier's token, so the maintainer's
 * ruling fixes how it may run: by hand, from the default branch, never on a pull request.
 */

const workflow = readFileSync(
  new URL("../.github/workflows/parakeet-bench.yml", import.meta.url),
  "utf8",
);

describe("parakeet-bench workflow", () => {
  it("is triggered by workflow_dispatch only", () => {
    const triggers = /^on:\n((?: .*\n)+)/m.exec(workflow)?.[1];
    expect(triggers).toBe("  workflow_dispatch:\n");
  });

  it("runs only from the default branch", () => {
    expect(workflow).toContain(
      "if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    );
  });

  it("passes the secrets through env, never into a script body", () => {
    const uses = workflow.split("\n").filter((l) => l.includes("${{ secrets."));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line).toMatch(/^ {10}[A-Z_]+: \$\{\{ secrets\.[A-Z_]+ \}\}$/);
    }
    expect(workflow).not.toMatch(
      /set -\w*x|echo[^\n]*\$\{?(TRANSCRIPTION_SERVICE_TOKEN|SERVICE_URL)/,
    );
  });

  it.each([
    [{ SERVICE_URL: "u", TRANSCRIPTION_SERVICE_TOKEN: "" }, "TRANSCRIPTION_SERVICE_TOKEN"],
    [{ SERVICE_URL: "", TRANSCRIPTION_SERVICE_TOKEN: "t" }, "TRANSCRIPTION_SERVICE_URL"],
    [
      { SERVICE_URL: "", TRANSCRIPTION_SERVICE_TOKEN: "" },
      "TRANSCRIPTION_SERVICE_URL TRANSCRIPTION_SERVICE_TOKEN",
    ],
    [{ SERVICE_URL: "u", TRANSCRIPTION_SERVICE_TOKEN: "t" }, undefined],
  ])("names exactly the secrets that are missing (%o)", (env, missing) => {
    const step = /name: Require the service secrets\n[^]*?run: \|\n((?: {10}.*\n)+)/.exec(workflow);
    const run = spawnSync("bash", ["-e", "-c", step?.[1] ?? "exit 99"], {
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
    });
    expect(run.status).toBe(missing ? 1 : 0);
    if (missing) expect(run.stdout).toContain(`secret not set: ${missing}. `);
    else expect(run.stdout).toBe("");
  });
});

describe("parakeet in-cluster bench Job template", () => {
  const job = readFileSync(new URL("../tools/parakeet/bench-job.yaml", import.meta.url), "utf8");
  const [prepare = "", bench = ""] = job.split(/^ {6}containers:$/m);

  it("gives the token to the bench container only, by reference", () => {
    expect(prepare).not.toContain("secretKeyRef:");
    expect(bench).toMatch(
      /name: TRANSCRIPTION_SERVICE_TOKEN\n +valueFrom:\n +secretKeyRef:\n +name: "__SECRET_NAME__"\n +key: "__SECRET_KEY__"/,
    );
    expect(job).toContain("automountServiceAccountToken: false");
    expect(job).not.toMatch(/set -\w*x|echo|printenv/);
  });

  it("digest-pins its images", () => {
    const images = [...job.matchAll(/image: (\S+)/g)].map((m) => m[1]);
    expect(images).toHaveLength(2);
    for (const image of images) expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });
});
