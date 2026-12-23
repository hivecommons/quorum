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
});
