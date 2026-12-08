import assert from "node:assert/strict";
import { test } from "node:test";
import {
  containsHotword,
  editDistance,
  hotwordRecall,
  normalize,
  quantile,
  wordErrorRate,
} from "../src/text.js";

test("normalize folds case, hyphens and punctuation", () => {
  assert.equal(normalize("Betty, leave."), "betty leave");
  assert.equal(normalize("Open quorum-companion!"), "open quorum companion");
  assert.equal(normalize("  Don't   'quote'  "), "don't quote");
});

test("editDistance counts substitutions, insertions and deletions", () => {
  assert.equal(editDistance(["a", "b", "c"], ["a", "b", "c"]), 0);
  assert.equal(editDistance(["a", "b", "c"], ["a", "x", "c"]), 1);
  assert.equal(editDistance(["a", "b"], ["a", "b", "c"]), 1);
  assert.equal(editDistance(["a", "b", "c"], []), 3);
});

test("wordErrorRate is corpus-level", () => {
  const wer = wordErrorRate([
    { ref: "hive queue please", hyp: "high school please" },
    { ref: "betty", hyp: "betty" },
  ]);
  assert.equal(wer, 2 / 4);
});

test("containsHotword needs whole adjacent words", () => {
  assert.ok(containsHotword("Betty, leave now.", "betty leave"));
  assert.ok(!containsHotword("Betty Lee", "betty leave"));
  assert.ok(!containsHotword("bettys", "betty"));
  assert.ok(containsHotword("look at quorum companion", "quorum-companion"));
});

test("hotwordRecall totals hits per hotword", () => {
  const r = hotwordRecall([
    { hyp: "Betty, check the hive queue", hotwords: ["Betty", "hive queue"] },
    { hyp: "Eddie, leave", hotwords: ["Betty", "betty leave"] },
  ]);
  assert.equal(r.hits, 2);
  assert.equal(r.expected, 4);
  assert.deepEqual(r.per.get("Betty"), { hits: 1, expected: 2 });
});

test("quantile uses nearest rank", () => {
  assert.equal(quantile([3, 1, 2, 4], 0.5), 2);
  assert.equal(quantile([3, 1, 2, 4], 0.95), 4);
  assert.ok(Number.isNaN(quantile([], 0.5)));
});
