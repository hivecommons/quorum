// Schema invariants for the spoken-line corpus: the scorecard's hotword recall and
// "Betty on addressed lines" columns are computed straight from this data, so a malformed
// phrase would silently skew them (#216).
import assert from "node:assert/strict";
import test from "node:test";
import { PHRASES, VOICES } from "../src/phrases.js";

test("every phrase is well-formed", () => {
  assert.ok(PHRASES.length > 0);
  for (const phrase of PHRASES) {
    assert.equal(typeof phrase.text, "string");
    assert.ok(phrase.text.length > 0, `empty text: ${JSON.stringify(phrase)}`);
    assert.ok(Array.isArray(phrase.hotwords), `no hotwords array: ${phrase.text}`);
    for (const hotword of phrase.hotwords) {
      assert.equal(typeof hotword, "string");
      assert.ok(hotword.length > 0, `empty hotword on: ${phrase.text}`);
    }
    assert.equal(typeof phrase.addressed, "boolean", `no addressed flag: ${phrase.text}`);
  }
});

test("every hotword occurs in its phrase, and addressed phrases name Betty", () => {
  for (const phrase of PHRASES) {
    const text = phrase.text.toLowerCase();
    for (const hotword of phrase.hotwords) {
      assert.ok(text.includes(hotword.toLowerCase()), `"${hotword}" not in "${phrase.text}"`);
    }
    if (phrase.addressed) {
      assert.ok(
        phrase.hotwords.includes("Betty"),
        `addressed without a Betty hotword: ${phrase.text}`,
      );
    }
  }
});

test("the corpus has no duplicate lines and contrasts hotwords and addressing", () => {
  const texts = PHRASES.map((phrase) => phrase.text);
  assert.equal(new Set(texts).size, texts.length);
  // The scorecard's columns need both sides of each contrast to mean anything.
  assert.ok(PHRASES.some((phrase) => phrase.hotwords.length === 0));
  assert.ok(PHRASES.some((phrase) => phrase.hotwords.length > 0));
  assert.ok(PHRASES.some((phrase) => phrase.addressed));
  assert.ok(PHRASES.some((phrase) => !phrase.addressed));
});

test("voices are distinct Kokoro speaker ids", () => {
  assert.ok(VOICES.length > 0);
  const sids = VOICES.map((voice) => voice.sid);
  const names = VOICES.map((voice) => voice.name);
  assert.equal(new Set(sids).size, sids.length);
  assert.equal(new Set(names).size, names.length);
  for (const voice of VOICES) {
    assert.equal(typeof voice.sid, "number");
    assert.equal(typeof voice.name, "string");
    assert.ok(voice.name.length > 0);
  }
});
