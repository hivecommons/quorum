import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LISTENING_TONE_TEXT } from "../src/vexa/adapter.js";

const SHORT_SHA_CHARS = 7;
/** base/values.yaml: mcp, gateway, admin-api, meeting-api, runtime, bot, agent-api, agent-worker. */
const VALUES_VEXA_IMAGES = 8;
/** base/transcription.yaml: the batch server and the GPU realtime server. */
const BASE_TRANSCRIPTION_IMAGES = 2;
/**
 * Environments render deploy/base with their own kustomization. hive-oke adds the CPU realtime
 * tier (the fetch-model init container and the server); lke adds no transcription of its own.
 */
const ENVIRONMENTS = [
  { dir: "hive-oke", extraTranscription: "transcription-rt-cpu.yaml", extraImages: 2 },
  { dir: "lke", extraTranscription: null, extraImages: 0 },
] as const;

function deployFile(...parts: string[]): string {
  return readFileSync(new URL(["..", "deploy", ...parts].join("/"), import.meta.url), "utf8");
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

describe("deploy/base pins", () => {
  const values = deployFile("base", "values.yaml");

  it("sets the bot's listening-tone trigger to the line the adapter sends", () => {
    expect(valueOf(values, "listeningToneTrigger")).toBe(LISTENING_TONE_TEXT);
  });

  it("pins every Vexa image to quorum.vexaCommit by tag and digest", () => {
    const commit = valueOf(values, "vexaCommit");
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    const tag = `main-${commit.slice(0, SHORT_SHA_CHARS)}-quorum`;
    const pinned = new RegExp(`^${tag}@sha256:[0-9a-f]{64}$`);
    const valuesPins = vexaPins(values);
    expect(valuesPins).toHaveLength(VALUES_VEXA_IMAGES);
    for (const pin of valuesPins) expect(pin).toMatch(pinned);
    // No other build is named anywhere, comments included.
    for (const m of values.matchAll(/main-[0-9a-f]{7,40}-quorum/g)) expect(m[0]).toBe(tag);
  });
});

describe.each(ENVIRONMENTS)("deploy/$dir pins", ({ dir, extraTranscription, extraImages }) => {
  it("renders the shared base (deploy/base) with its own kustomization", () => {
    const kustomization = deployFile(dir, "kustomization.yaml");
    expect(kustomization).toContain("- ../base");
    expect(kustomization).toContain("kind: Kustomization");
  });

  it("pins every transcription image in the base and this environment to quorum.vexaCommit", () => {
    const commit = valueOf(deployFile("base", "values.yaml"), "vexaCommit");
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    const tag = `main-${commit.slice(0, SHORT_SHA_CHARS)}-quorum`;
    const pinned = new RegExp(`^${tag}@sha256:[0-9a-f]{64}$`);
    const texts = [deployFile("base", "transcription.yaml")];
    if (extraTranscription) texts.push(deployFile(dir, extraTranscription));
    const pins = texts.flatMap(vexaPins);
    expect(pins).toHaveLength(BASE_TRANSCRIPTION_IMAGES + extraImages);
    for (const pin of pins) expect(pin).toMatch(pinned);
    // No other build is named anywhere, comments included.
    for (const text of texts) {
      for (const m of text.matchAll(/main-[0-9a-f]{7,40}-quorum/g)) expect(m[0]).toBe(tag);
    }
  });
});

describe("deploy/selfhost pins", () => {
  const compose = deployFile("selfhost", "docker-compose.yml");

  it("runs the same transcription build as the cluster trees", () => {
    // The recipe must not become a third tree pinning its own Vexa build (#220, #263): it runs
    // exactly the CPU image the cluster's shared batch tier runs, tag and digest.
    const commit = valueOf(deployFile("base", "values.yaml"), "vexaCommit");
    const tag = `main-${commit.slice(0, SHORT_SHA_CHARS)}-quorum`;
    const clusterCpu = [
      ...deployFile("base", "transcription.yaml").matchAll(/vexa-transcription-cpu:(main-\S+)/g),
    ].map((m) => m[1] ?? "");
    expect(clusterCpu).toHaveLength(1);
    expect(vexaPins(compose)).toEqual(clusterCpu);
    // No other build is named anywhere, comments included.
    for (const m of compose.matchAll(/main-[0-9a-f]{7,40}-quorum/g)) expect(m[0]).toBe(tag);
  });

  it("runs the same Kokoro TTS build as the cluster's CPU tier", () => {
    const clusterTts = deployFile("hive-oke", "tts-cpu.yaml").match(
      /ghcr\.io\/remsky\/kokoro-fastapi-cpu:\S+/,
    );
    expect(clusterTts).toHaveLength(1);
    expect(compose).toContain(clusterTts?.[0] ?? "");
    // No other build is named anywhere, comments included.
    for (const m of compose.matchAll(/ghcr\.io\/remsky\/kokoro-fastapi-cpu:\S+/g)) {
      expect(m[0]).toBe(clusterTts?.[0] ?? "");
    }
  });
});
