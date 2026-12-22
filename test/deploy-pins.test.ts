import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LISTENING_TONE_TEXT } from "../src/vexa/adapter.js";

const SHORT_SHA_CHARS = 7;
/** values.yaml: mcp, gateway, admin-api, meeting-api, runtime, bot, agent-api, agent-worker. */
const VALUES_VEXA_IMAGES = 8;
/**
 * transcriptionImages counts transcription.yaml. hive-oke: the batch server, the realtime
 * fetch-model init and server, and the GPU server. lke: the batch server and the GPU server.
 */
const DEPLOYMENTS = [
  { dir: "hive-oke", transcriptionImages: 4 },
  { dir: "lke", transcriptionImages: 2 },
];
/** Files deploy/lke carries as verbatim copies of deploy/hive-oke. */
const SHARED_FILES = ["namespace.yaml", "prepull.yaml", "searxng.yaml", "smoke.sh", "smoke_api.py"];

function deployFile(dir: string, name: string): string {
  return readFileSync(new URL(`../deploy/${dir}/${name}`, import.meta.url), "utf8");
}

/** The one value of a `key: value` line in values.yaml, quotes removed; fails unless exactly one. */
function valueOf(values: string, key: string): string {
  const found = [...values.matchAll(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, "gm"))];
  expect(found, `${key} in values.yaml`).toHaveLength(1);
  return (found[0]?.[1] ?? "").replace(/^"(.*)"$/, "$1");
}

/** Every Vexa image reference (a `tag:` or `...image:` line naming a main-<sha>-quorum build). */
function vexaPins(text: string): string[] {
  const line = /^\s*(?:tag|[A-Za-z]*[iI]mage):\s*(?:\S+:)?(main-\S+)\s*$/gm;
  return [...text.matchAll(line)].map((m) => m[1] ?? "");
}

describe.each(DEPLOYMENTS)("deploy/$dir pins", ({ dir, transcriptionImages }) => {
  const values = deployFile(dir, "values.yaml");
  const transcription = deployFile(dir, "transcription.yaml");

  it("sets the bot's listening-tone trigger to the line the adapter sends", () => {
    expect(valueOf(values, "listeningToneTrigger")).toBe(LISTENING_TONE_TEXT);
  });

  it("pins every Vexa image to quorum.vexaCommit by tag and digest", () => {
    const commit = valueOf(values, "vexaCommit");
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    const tag = `main-${commit.slice(0, SHORT_SHA_CHARS)}-quorum`;
    const pinned = new RegExp(`^${tag}@sha256:[0-9a-f]{64}$`);
    const valuesPins = vexaPins(values);
    const transcriptionPins = vexaPins(transcription);
    expect(valuesPins).toHaveLength(VALUES_VEXA_IMAGES);
    expect(transcriptionPins).toHaveLength(transcriptionImages);
    for (const pin of [...valuesPins, ...transcriptionPins]) expect(pin).toMatch(pinned);
    // No other build is named anywhere, comments included.
    for (const text of [values, transcription]) {
      for (const m of text.matchAll(/main-[0-9a-f]{7,40}-quorum/g)) expect(m[0]).toBe(tag);
    }
  });
});

describe("deploy/lke shared files", () => {
  it.each(SHARED_FILES)("keeps %s identical to deploy/hive-oke", (name) => {
    expect(deployFile("lke", name)).toBe(deployFile("hive-oke", name));
  });
});

describe("deploy/selfhost pins", () => {
  const compose = readFileSync(
    new URL("../deploy/selfhost/docker-compose.yml", import.meta.url),
    "utf8",
  );

  it("runs the same transcription build as the cluster trees", () => {
    // The recipe must not become a third tree pinning its own Vexa build (#220, #263): it runs
    // exactly the CPU image deploy/lke's batch tier runs, tag and digest.
    const commit = valueOf(deployFile("lke", "values.yaml"), "vexaCommit");
    const tag = `main-${commit.slice(0, SHORT_SHA_CHARS)}-quorum`;
    const clusterCpu = [
      ...deployFile("lke", "transcription.yaml").matchAll(/vexa-transcription-cpu:(main-\S+)/g),
    ].map((m) => m[1] ?? "");
    expect(clusterCpu).toHaveLength(1);
    expect(vexaPins(compose)).toEqual(clusterCpu);
    // No other build is named anywhere, comments included.
    for (const m of compose.matchAll(/main-[0-9a-f]{7,40}-quorum/g)) expect(m[0]).toBe(tag);
  });
});
