import assert from "node:assert/strict";
import { test } from "node:test";
import { PHRASES, VOICES } from "../src/phrases.js";
import { containsHotword } from "../src/text.js";

test("every phrase has non-empty text, string hotwords and a boolean addressed flag", () => {
  assert.ok(PHRASES.length > 0);
  PHRASES.forEach((p, i) => {
    assert.equal(typeof p.text, "string", `phrase ${i}: text must be a string`);
    assert.ok(p.text.trim().length > 0, `phrase ${i}: text must be non-empty`);
    assert.ok(Array.isArray(p.hotwords), `phrase ${i}: hotwords must be an array`);
    p.hotwords.forEach((h) =>
      assert.equal(typeof h, "string", `phrase ${i}: hotword must be a string`),
    );
    assert.equal(typeof p.addressed, "boolean", `phrase ${i}: addressed must be a boolean`);
  });
});

test("every hotword actually appears in its phrase, as the scorer matches it", () => {
  PHRASES.forEach((p, i) => {
    p.hotwords.forEach((h) => {
      assert.ok(containsHotword(p.text, h), `phrase ${i}: hotword "${h}" not found in "${p.text}"`);
    });
  });
});

test("no phrase repeats a hotword and no two phrases share the same line", () => {
  const seen = new Set();
  PHRASES.forEach((p, i) => {
    const unique = new Set(p.hotwords);
    assert.equal(unique.size, p.hotwords.length, `phrase ${i}: duplicate hotwords`);
    assert.ok(!seen.has(p.text), `duplicate line: "${p.text}"`);
    seen.add(p.text);
  });
});

test("the corpus has both addressed and unaddressed lines", () => {
  const addressed = PHRASES.filter((p) => p.addressed).length;
  assert.ok(addressed > 0, "no addressed lines for the Betty-precision metric");
  assert.ok(addressed < PHRASES.length, "no unaddressed lines");
});

test("voices are distinct, named, and use integer speaker ids", () => {
  assert.ok(VOICES.length > 0);
  const sids = new Set();
  const names = new Set();
  VOICES.forEach((v) => {
    assert.ok(Number.isInteger(v.sid), `voice sid must be an integer: ${v.sid}`);
    assert.equal(typeof v.name, "string");
    assert.ok(v.name.length > 0, "voice name must be non-empty");
    sids.add(v.sid);
    names.add(v.name);
  });
  assert.equal(sids.size, VOICES.length, "duplicate voice sid");
  assert.equal(names.size, VOICES.length, "duplicate voice name");
});
