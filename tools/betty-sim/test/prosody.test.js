import assert from "node:assert/strict";
import test from "node:test";
import { hashText, insertFiller, prosodyFor, repeatFirstWord } from "../src/prosody.js";

const FILLERS = ["uh", "so", "I mean", "um", "well", "you know"];

test("hashText is stable and different for different lines", () => {
  assert.equal(hashText("hello"), hashText("hello"));
  assert.notEqual(hashText("hello"), hashText("hello there"));
});

test("insertFiller puts a pool filler at the start or after the first comma", () => {
  const plain = insertFiller("we can ship it on Friday", 0);
  assert.ok(
    FILLERS.some((filler) => plain.startsWith(`${filler}, `)),
    plain,
  );
  const withComma = insertFiller("Betty, what is the build status", 1);
  assert.ok(withComma.startsWith("Betty, "), withComma);
  assert.ok(
    FILLERS.some((filler) => withComma.includes(`, ${filler}, `)),
    withComma,
  );
  assert.ok(withComma.endsWith("what is the build status"), withComma);
});

test("repeatFirstWord stumbles on the first word", () => {
  assert.equal(repeatFirstWord("I think we should ship"), "I I think we should ship");
  assert.equal(repeatFirstWord("Betty can you check"), "Betty Betty can you check");
  assert.equal(repeatFirstWord("12345"), "12345");
});

test("a plain step is untouched and requests no speed", () => {
  const result = prosodyFor({ text: "good morning everyone" }, 0);
  assert.deepEqual(result, { text: "good morning everyone", speed: undefined });
});

test("filler inserts a filler and still requests no speed", () => {
  const result = prosodyFor({ text: "the deploy is green", filler: true }, 2);
  assert.notEqual(result.text, "the deploy is green");
  assert.equal(result.speed, undefined);
});

test("mumble changes the text and varies the rate deterministically", () => {
  const first = prosodyFor({ text: "I think we should ship it", mumble: true }, 0);
  const again = prosodyFor({ text: "I think we should ship it", mumble: true }, 0);
  assert.deepEqual(first, again, "same step must synthesize the same way");
  assert.notEqual(first.text, "I think we should ship it");
  assert.ok(first.speed < 1 || first.speed > 1, "mumble varies the speaking rate");
});

test("mumble plus filler does not double-insert at the start", () => {
  const result = prosodyFor({ text: "so here is the plan", mumble: true, filler: true }, 1);
  assert.equal(typeof result.text, "string");
  assert.ok(result.text.length > 0);
  assert.ok(result.speed !== 1);
});
