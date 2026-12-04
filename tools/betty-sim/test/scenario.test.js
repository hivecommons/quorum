import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ScenarioError, parseScenario, parseScenarioText } from "../src/scenario.js";

const MINIMAL = {
  name: "minimal",
  speakers: [{ name: "Alice" }],
  steps: [{ speaker: "Alice", mode: "chat", text: "hello" }],
};

test("parses a minimal scenario with defaults", () => {
  const scenario = parseScenario(MINIMAL);
  assert.equal(scenario.name, "minimal");
  assert.deepEqual(scenario.speakers, [{ name: "Alice", nickname: "Alice", voice: "af_heart" }]);
  assert.deepEqual(scenario.steps, [
    {
      speaker: "Alice",
      mode: "chat",
      text: "hello",
      delayMs: 0,
      waitForReplyMs: 0,
    },
  ]);
});

test("keeps steps in file order", () => {
  const scenario = parseScenario({
    speakers: [{ name: "Alice" }, { name: "Bob" }],
    steps: [
      { speaker: "Bob", mode: "chat", text: "third" },
      { speaker: "Alice", mode: "voice", text: "first" },
      { speaker: "Bob", mode: "voice", text: "second" },
    ],
  });
  assert.deepEqual(
    scenario.steps.map((s) => s.text),
    ["third", "first", "second"],
  );
});

test("carries speaker nickname and voice, and step timing", () => {
  const scenario = parseScenario({
    speakers: [{ name: "Alice", nickname: "Alice (sim)", voice: "am_michael" }],
    steps: [
      { speaker: "Alice", mode: "voice", text: "hi", delay_ms: 250, wait_for_reply_ms: 3000 },
    ],
  });
  assert.equal(scenario.speakers[0].nickname, "Alice (sim)");
  assert.equal(scenario.speakers[0].voice, "am_michael");
  assert.equal(scenario.steps[0].delayMs, 250);
  assert.equal(scenario.steps[0].waitForReplyMs, 3000);
});

test("rejects an unknown mode", () => {
  assert.throws(
    () => parseScenario({ ...MINIMAL, steps: [{ speaker: "Alice", mode: "video", text: "x" }] }),
    ScenarioError,
  );
});

test("rejects a step naming an undeclared speaker", () => {
  assert.throws(
    () => parseScenario({ ...MINIMAL, steps: [{ speaker: "Bob", mode: "chat", text: "x" }] }),
    /not declared in speakers/,
  );
});

test("rejects duplicate speakers", () => {
  assert.throws(
    () => parseScenario({ ...MINIMAL, speakers: [{ name: "Alice" }, { name: "Alice" }] }),
    /duplicate speaker/,
  );
});

test("rejects empty steps and unknown keys", () => {
  assert.throws(() => parseScenario({ ...MINIMAL, steps: [] }), /non-empty array/);
  assert.throws(() => parseScenario({ ...MINIMAL, extra: true }), /unknown key "extra"/);
  assert.throws(
    () =>
      parseScenario({
        ...MINIMAL,
        steps: [{ speaker: "Alice", mode: "chat", text: "x", at_ms: 5 }],
      }),
    /unknown key "at_ms"/,
  );
});

test("rejects a nickname over Discord's 32-character limit", () => {
  assert.throws(
    () => parseScenario({ ...MINIMAL, speakers: [{ name: "Alice", nickname: "x".repeat(33) }] }),
    /at most 32/,
  );
});

test("aborts on invalid JSON with the source in the message", () => {
  assert.throws(
    () => parseScenarioText("{not json", "scenario.json"),
    /scenario.json: invalid JSON/,
  );
});

test("prefixes validation errors with the source", () => {
  assert.throws(() => parseScenarioText("{}", "scenario.json"), /scenario.json: speakers/);
});

test("every bundled example scenario parses", () => {
  const dir = fileURLToPath(new URL("../scenarios/", import.meta.url));
  const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
  assert.ok(files.length >= 3, "expected the one-, two- and three-person examples");
  for (const file of files) {
    const scenario = parseScenarioText(readFileSync(join(dir, file), "utf8"), file);
    assert.ok(scenario.steps.length > 0, `${file} has steps`);
  }
});
