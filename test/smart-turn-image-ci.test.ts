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

describe("smart-turn sidecar image CI", () => {
  it("builds the tools/smart-turn image", () => {
    // The build is what runs fetch-model.sh and its SHA-256 check inside the container.
    expect(ci).toMatch(/run: docker build -t smart-turn-sidecar tools\/smart-turn\n/);
  });

  it("runs the container and polls its health endpoint", () => {
    // /healthz only answers after server.py has constructed the Detector, so this poll
    // exercises the ENTRYPOINT with SMART_TURN_MODEL set — the path the unit tests skip.
    expect(ci).toMatch(/docker run -d --name smart-turn-sidecar .*-p 127\.0\.0\.1:8081:8081/);
    // The image binds loopback and requires a token (#245, #286), so the smoke test must
    // bind 0.0.0.0 for the published port to reach it and send the key on /healthz.
    expect(ci).toMatch(/-e SMART_TURN_TOKEN=\S+/);
    expect(ci).toMatch(/-e SMART_TURN_HOST=0\.0\.0\.0/);
    expect(ci).toMatch(/curl -fsS -H 'X-API-Key: [^']+' http:\/\/127\.0\.0\.1:8081\/healthz/);
  });
});
