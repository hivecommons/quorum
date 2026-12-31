import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #253: the Docker image is the documented way to run the smart-turn sidecar, but nothing
 * executed the Dockerfile — the CI unit tests run on host Python and skip the model path
 * entirely (fetch-model.sh, the ENTRYPOINT with SMART_TURN_MODEL set). These pins keep CI
 * building and smoke-testing the container, so a broken Dockerfile, a requirements.txt bump
 * that fails to install in the slim base image, or a bad model URL or checksum in
 * fetch-model.sh surfaces on the pull request instead of at a manual deploy-time build.
 */

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const dockerfile = readFileSync(new URL("../tools/smart-turn/Dockerfile", import.meta.url), "utf8");
const requirements = readFileSync(
  new URL("../tools/smart-turn/requirements.txt", import.meta.url),
  "utf8",
);
const fetchModel = readFileSync(
  new URL("../tools/smart-turn/fetch-model.sh", import.meta.url),
  "utf8",
);

describe("smart-turn sidecar image CI", () => {
  it("builds the tools/smart-turn image", () => {
    // The build is what runs fetch-model.sh and its SHA-256 check inside the container.
    expect(ci).toMatch(/context: tools\/smart-turn\n/);
    expect(ci).toMatch(/load: true\n\s+tags: smart-turn-sidecar\n/);
  });

  it("caches the image layers between runs (#511)", () => {
    expect(ci).toMatch(/cache-from: type=gha,scope=smart-turn\n/);
    expect(ci).toMatch(/cache-to: type=gha,scope=smart-turn,mode=max\n/);
  });

  it("runs the container and polls its health endpoint", () => {
    // /healthz only answers after server.py has constructed the Detector, so this poll
    // exercises the ENTRYPOINT with SMART_TURN_MODEL set — the path the unit tests skip.
    expect(ci).toMatch(/docker run -d --name smart-turn-sidecar -p 127\.0\.0\.1:8081:8081/);
    expect(ci).toMatch(
      /curl -fsS -H "X-API-Key: \$SMART_TURN_TOKEN" http:\/\/127\.0\.0\.1:8081\/healthz/,
    );
  });

  it("starts the container with a token and a bind its published port can reach", () => {
    // #323: server.py refuses to start without SMART_TURN_TOKEN (#286), and the image
    // binds 127.0.0.1 inside the container (#245), which -p cannot reach. Without both,
    // the container exits or stays unreachable and /healthz never answers.
    expect(ci).toMatch(/SMART_TURN_TOKEN: ci-smoke\n/);
    expect(ci).toMatch(/-e SMART_TURN_TOKEN -e SMART_TURN_HOST=0\.0\.0\.0 smart-turn-sidecar\n/);
    // The token gate itself: a probe without the key must be refused.
    expect(ci).toMatch(/if \[ "\$status" != "401" \]/);
  });

  it("installs the Python dependencies with --require-hashes (#520)", () => {
    // The exact-version pins alone trusted TLS transport: a wheel replaced on PyPI under
    // an already-released version would enter the image unchecked — the one unverified
    // download in the build once the base image was digest-pinned and the model
    // SHA-256-checked. Both installs (the CI host Python and the Dockerfile) must verify
    // every wheel against the hashes in requirements.txt.
    expect(ci).toMatch(/pip install --require-hashes -r requirements\.txt\n/);
    expect(dockerfile).toMatch(/--no-cache-dir --require-hashes -r requirements\.txt\n/);
  });

  it("hash-pins every requirement in tools/smart-turn/requirements.txt (#520)", () => {
    // --require-hashes only verifies what the file pins. Every entry — the three reviewed
    // top-level pins and the transitive closure --require-hashes makes pip need — must be
    // an exact pin carrying at least one sha256, or a replaced wheel installs unchecked.
    const entries = requirements
      .replace(/\\\n/g, " ")
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(entries.length, `${entries.length} pinned requirements`).toBeGreaterThanOrEqual(30);
    for (const entry of entries) {
      expect(entry, entry).toMatch(/^[\w.-]+==\S+(\s+--hash=sha256:[0-9a-f]{64})+$/);
    }
    // The three reviewed top-level pins stay recognizable as the file's head.
    for (const pin of ["numpy==", "onnxruntime==", "transformers=="]) {
      expect(requirements).toContain(`\n${pin}`);
    }
  });

  it("retries the model download on transient errors (#552)", () => {
    // The fetch runs only when the image layer cache is cold (#511), so a bare
    // curl -fsSL made one transient model-host error — an HTTP 504 in the observed
    // failure — fail the whole CI smart-turn job for an otherwise-unrelated commit.
    // --retry alone covers curl's transient HTTP responses (408/429/5xx);
    // --retry-all-errors also covers one-off network faults (resets, timeouts).
    // The SHA-256 check on the following lines still fails the build on corruption.
    expect(fetchModel).toMatch(
      /curl -fsSL --retry \d+ --retry-delay \d+ --retry-all-errors "\$url" -o "\$file"/,
    );
  });
});
