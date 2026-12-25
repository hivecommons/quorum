import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The degraded-meeting runbook named only hive-oke, whose tier names do not exist on the LKE
 * central service, and no runbook rolled that service back.
 */

const runbook = readFileSync(new URL("../runbooks/meeting-degraded.md", import.meta.url), "utf8");

describe("degraded-meeting runbook on the shared meetings service", () => {
  it.each([
    "kubectl --context hive-ci -n meetings get pods -l app.kubernetes.io/name=vexa-transcription-rt-gpu",
    "kubectl --context hive-ci -n meetings get pods -l app.kubernetes.io/name=vexa-tts-gpu",
    "## Which cluster",
    "## Rolling back the meetings service",
    "deploy/lke/install.sh",
  ])("names %s", (needle) => {
    expect(runbook).toContain(needle);
  });
});
