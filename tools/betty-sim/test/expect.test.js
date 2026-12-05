import assert from "node:assert/strict";
import test from "node:test";
import { evaluateExpectation, exitCodeFor, formatScorecard, summarize } from "../src/expect.js";

const yes = { reply: "yes", byS: 10 };
const eventual = { reply: "eventual", byS: 30 };
const no = { reply: "no", byS: 4 };

test("a reply passes yes and eventual", () => {
  for (const expectation of [yes, eventual]) {
    const result = evaluateExpectation(expectation, { replied: true, elapsedMs: 4_200 });
    assert.equal(result.pass, true);
    assert.match(result.detail, /reply after 4\.2 s/);
  }
});

test("silence fails yes and eventual", () => {
  const yesResult = evaluateExpectation(yes, { replied: false, elapsedMs: 10_000 });
  assert.equal(yesResult.pass, false);
  assert.match(yesResult.detail, /no reply within 10 s/);
  const eventualResult = evaluateExpectation(eventual, { replied: false, elapsedMs: 30_000 });
  assert.equal(eventualResult.pass, false);
  assert.match(eventualResult.detail, /no reply within 30 s/);
});

test("silence passes a no expectation, and a reply fails it", () => {
  assert.equal(evaluateExpectation(no, { replied: false }).pass, true);
  const violation = evaluateExpectation(no, {
    replied: true,
    elapsedMs: 1_500,
    author: "Betty",
  });
  assert.equal(violation.pass, false);
  assert.match(violation.detail, /unexpected reply from Betty/);
});

test("an interrupted window scores honest partials", () => {
  assert.equal(evaluateExpectation(yes, { replied: false, aborted: true }).pass, false);
  assert.equal(evaluateExpectation(no, { replied: false, aborted: true }).pass, true);
});

test("summarize counts passes and failures and keeps line order", () => {
  const summary = summarize([
    {
      index: 0,
      speaker: "Ana",
      text: "q",
      expectation: yes,
      outcome: { replied: true, elapsedMs: 900 },
    },
    { index: 1, speaker: "Ben", text: "aside", expectation: no, outcome: { replied: false } },
    { index: 2, speaker: "Ana", text: "q2", expectation: yes, outcome: { replied: false } },
  ]);
  assert.equal(summary.scored, 3);
  assert.equal(summary.passed, 2);
  assert.equal(summary.failed, 1);
  assert.deepEqual(
    summary.lines.map((line) => line.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    summary.lines.map((line) => line.pass),
    [true, true, false],
  );
});

test("formatScorecard has one row per line plus a total and a strict verdict", () => {
  const summary = summarize([
    {
      index: 0,
      speaker: "Ana",
      text: "q",
      expectation: yes,
      outcome: { replied: true, elapsedMs: 2_000 },
    },
    { index: 1, speaker: "Ben", text: "q2", expectation: no, outcome: { replied: false } },
  ]);
  const text = formatScorecard("standup", summary, true);
  const lines = text.split("\n");
  assert.match(lines[0], /^PASS \[1\] Ana: reply after 2\.0 s \(expected yes within 10 s\)$/);
  assert.match(lines[1], /^PASS \[2\] Ben: silence held for 4 s/);
  assert.match(lines[2], /scorecard standup: 2\/2 lines passed STRICT PASS/);
});

test("formatScorecard marks a strict failure", () => {
  const summary = summarize([
    { index: 0, speaker: "Ana", text: "q", expectation: yes, outcome: { replied: false } },
  ]);
  assert.match(formatScorecard("x", summary, true), /0\/1 lines passed, 1 failed STRICT FAIL/);
  assert.match(formatScorecard("x", summary, false), /^PASS|^FAIL/);
});

test("exitCodeFor is nonzero only for a failed strict scenario", () => {
  const failing = { scored: 1, passed: 0, failed: 1, lines: [] };
  const passing = { scored: 1, passed: 1, failed: 0, lines: [] };
  assert.equal(exitCodeFor({ strict: true, summary: failing }), 1);
  assert.equal(exitCodeFor({ strict: false, summary: failing }), 0);
  assert.equal(exitCodeFor({ strict: true, summary: passing }), 0);
  assert.equal(exitCodeFor({ strict: true, summary: undefined }), 0);
});
