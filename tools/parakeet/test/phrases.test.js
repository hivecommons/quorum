import assert from "node:assert/strict";
import { test } from "node:test";
import { PHRASES, VOICES } from "../src/phrases.js";
import { containsHotword } from "../src/text.js";

test("every phrase has non-empty text, a hotwords array and a boolean addressed", () => {
  assert.ok(PHRASES.length > 0);
  for (const p of PHRASES) {
    assert.equal(typeof p.text, "string");
    assert.ok(p.text.length > 0);
    assert.ok(Array.isArray(p.hotwords));
    p.hotwords.forEach((h) => assert.equal(typeof h, "string"));
    assert.equal(typeof p.addressed, "boolean");
  }
});

test("every hotword occurs in its line, per the scoring matcher", () => {
  for (const p of PHRASES) {
    for (const h of p.hotwords) {
      assert.ok(
        containsHotword(p.text, h),
        `"${h}" not found in "${p.text}"`,
      );
    }
  }
});

test("addressed lines are exactly the lines that name Betty", () => {
  for (const p of PHRASES) {
    assert.equal(p.addressed, containsHotword(p.text, "Betty"), `"${p.text}"`);
  }
});

test("no phrase line is duplicated", () => {
  const texts = PHRASES.map((p) => p.text);
  assert.equal(new Set(texts).size, texts.length);
});

test("VOICES are distinct and usable in rotation", () => {
  assert.ok(VOICES.length > 0);
  const sids = VOICES.map((v) => v.sid);
  const names = VOICES.map((v) => v.name);
  assert.equal(new Set(sids).size, sids.length);
  assert.equal(new Set(names).size, names.length);
  for (const v of VOICES) {
    assert.equal(typeof v.sid, "number");
    assert.ok(v.name.length > 0);
  }
  // make-fixture.js rotates voices by index
  PHRASES.forEach((_, i) => assert.ok(VOICES[i % VOICES.length]));
});
