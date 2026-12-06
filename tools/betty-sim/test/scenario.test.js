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
      overlap: false,
      interruptMs: 0,
      mumble: false,
      filler: false,
      expectation: undefined,
    },
  ]);
  assert.equal(scenario.strict, false);
});

test("parses the noise bed SNR and rejects out-of-range values", () => {
  assert.equal(parseScenario(MINIMAL).noiseSnrDb, undefined);
  assert.equal(parseScenario({ ...MINIMAL, noise_snr_db: 8 }).noiseSnrDb, 8);
  assert.equal(parseScenario({ ...MINIMAL, noise_snr_db: -2.5 }).noiseSnrDb, -2.5);
  for (const bad of ["8", -11, 61, Number.NaN, null]) {
    assert.throws(
      () => parseScenario({ ...MINIMAL, noise_snr_db: bad }),
      /noise_snr_db: must be a number of dB from -10 to 60/,
    );
  }
});

test("the noisy-room scenario carries the 8 dB fixture and scored voice lines", () => {
  const path = fileURLToPath(new URL("../scenarios/noisy-room.json", import.meta.url));
  const scenario = parseScenarioText(readFileSync(path, "utf8"), "noisy-room.json");
  assert.equal(scenario.noiseSnrDb, 8);
  assert.equal(scenario.strict, true);
  const scored = scenario.steps.filter((step) => step.mode === "voice" && step.expectation);
  assert.ok(scored.length >= 2);
});

test("parses cadence, prosody and expectation fields", () => {
  const scenario = parseScenario({
    name: "cadence",
    strict: true,
    speakers: [{ name: "Alice" }, { name: "Bob" }],
    steps: [
      { speaker: "Alice", mode: "voice", text: "we shipped it", delay_ms: 300 },
      {
        speaker: "Bob",
        mode: "voice",
        text: "wait, really",
        overlap: true,
        mumble: true,
        filler: true,
        expectation: { reply: "eventual", by_s: 12.5 },
      },
      { speaker: "Alice", mode: "voice", text: "yeah", interrupt_ms: 250 },
      { speaker: "Bob", mode: "voice", text: "nice", expectation: { reply: "no", by_s: 4 } },
    ],
  });
  assert.equal(scenario.strict, true);
  assert.equal(scenario.steps[1].overlap, true);
  assert.equal(scenario.steps[1].mumble, true);
  assert.equal(scenario.steps[1].filler, true);
  assert.deepEqual(scenario.steps[1].expectation, { reply: "eventual", byS: 12.5 });
  assert.equal(scenario.steps[2].interruptMs, 250);
  assert.deepEqual(scenario.steps[3].expectation, { reply: "no", byS: 4 });
});

test("rejects overlap together with interrupt_ms", () => {
  assert.throws(
    () =>
      parseScenario({
        ...MINIMAL,
        steps: [{ speaker: "Alice", mode: "voice", text: "x", overlap: true, interrupt_ms: 100 }],
      }),
    /cannot both be set/,
  );
});

test("rejects a malformed expectation", () => {
  const step = (expectation) => ({
    ...MINIMAL,
    steps: [{ speaker: "Alice", mode: "voice", text: "x", expectation }],
  });
  assert.throws(() => parseScenario(step({ reply: "maybe", by_s: 5 })), /must be "yes"/);
  assert.throws(() => parseScenario(step({ reply: "yes", by_s: 0 })), /positive number/);
  assert.throws(() => parseScenario(step({ reply: "yes", by_s: "5" })), /positive number/);
  assert.throws(() => parseScenario(step({ reply: "yes" })), /positive number/);
  assert.throws(() => parseScenario(step({ reply: "yes", by_s: 5, at: 1 })), /unknown key "at"/);
});

test("rejects non-boolean cadence flags", () => {
  assert.throws(
    () =>
      parseScenario({
        ...MINIMAL,
        steps: [{ speaker: "Alice", mode: "voice", text: "x", overlap: "yes" }],
      }),
    /must be a boolean/,
  );
  assert.throws(() => parseScenario({ ...MINIMAL, strict: "yes" }), /must be a boolean/);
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

test("the realistic pack parses and keeps conference-call shape", () => {
  const dir = fileURLToPath(new URL("../scenarios/realistic/", import.meta.url));
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  assert.ok(files.length >= 6, "expected six realistic call scripts");
  for (const file of files) {
    const scenario = parseScenarioText(readFileSync(join(dir, file), "utf8"), file);
    const where = `${file}:`;
    assert.ok(scenario.steps.length >= 20, `${where} at least 20 lines`);
    assert.ok(scenario.steps.length <= 40, `${where} at most 40 lines`);
    assert.ok(
      scenario.speakers.length >= 2 && scenario.speakers.length <= 3,
      `${where} 2-3 people`,
    );
    assert.equal(typeof scenario.strict, "boolean", `${where} strict flag`);
    const scored = scenario.steps.filter((step) => step.expectation);
    assert.ok(scored.length >= 3, `${where} at least three scored lines`);
    for (const step of scored) {
      assert.ok(step.expectation.byS > 0, `${where} positive reply window`);
    }
    const overlapped = scenario.steps.filter((step) => step.overlap || step.interruptMs > 0);
    assert.ok(overlapped.length >= 1, `${where} some overlap or interruption`);
    const prosody = scenario.steps.filter((step) => step.mumble || step.filler);
    assert.ok(prosody.length >= 2, `${where} some fillers or mumbles`);
  }
});
