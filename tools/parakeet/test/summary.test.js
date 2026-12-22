import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeCondition } from "../src/summary.js";

test("summarizeCondition reports the scorecard columns", () => {
  const s = summarizeCondition([
    {
      ref: "Betty, check the hive queue",
      hyp: "Betty, check the hive queue",
      hotwords: ["hive queue"],
      addressed: true,
    },
    {
      ref: "please review the pull requests",
      hyp: "please review the pull request",
      hotwords: ["pull requests"],
      addressed: false,
    },
  ]);
  assert.equal(s.n, 2);
  assert.equal(s.wer, 1 / 10);
  assert.equal(s.hotwordRecall, 0.5);
  assert.equal(s.hotwordHits, "1/2");
  assert.equal(s.addressedNameRecall, 1);
  assert.equal(s.addressedNameHits, "1/1");
});

test("summarizeCondition counts an addressed line only in the name columns", () => {
  const s = summarizeCondition([
    { ref: "Betty, leave", hyp: "Eddie, leave", hotwords: ["betty leave"], addressed: true },
    {
      ref: "open the hive queue",
      hyp: "open the hive queue",
      hotwords: ["hive queue"],
      addressed: false,
    },
  ]);
  assert.equal(s.wer, 1 / 6);
  assert.equal(s.hotwordRecall, 0.5);
  assert.equal(s.addressedNameRecall, 0);
  assert.equal(s.addressedNameHits, "0/1");
});

test("summarizeCondition tolerates items without hotwords or addressed flag", () => {
  const s = summarizeCondition([{ ref: "hello there", hyp: "hello there" }]);
  assert.equal(s.n, 1);
  assert.equal(s.wer, 0);
  assert.equal(s.hotwordRecall, 1);
  assert.equal(s.hotwordHits, "0/0");
  assert.equal(s.addressedNameHits, "0/0");
});
