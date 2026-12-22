import assert from "node:assert/strict";
import test from "node:test";
import { PHRASES, VOICES } from "../src/phrases.js";

test("every phrase has a text, a hotword list and an addressed flag", () => {
  assert.ok(PHRASES.length >= 10);
  for (const phrase of PHRASES) {
    assert.equal(typeof phrase.text, "string");
    assert.ok(phrase.text.length > 0);
    assert.ok(Array.isArray(phrase.hotwords));
    assert.equal(typeof phrase.addressed, "boolean");
  }
});

test("every hotword actually occurs in its phrase's text", () => {
  // The scorecard counts a hotword hit when the hypothesis contains it; a hotword missing
  // from the reference text itself would make the recall denominator wrong.
  for (const phrase of PHRASES) {
    for (const hotword of phrase.hotwords) {
      assert.ok(
        phrase.text.toLowerCase().includes(hotword.toLowerCase()),
        `"${hotword}" not in "${phrase.text}"`,
      );
    }
  }
});

test("only lines addressing Betty are marked addressed, and they name her", () => {
  for (const phrase of PHRASES) {
    if (phrase.addressed) {
      assert.ok(
        phrase.text.toLowerCase().includes("betty"),
        `addressed line does not name Betty: "${phrase.text}"`,
      );
      assert.ok(phrase.hotwords.includes("Betty"));
    }
  }
  assert.ok(
    PHRASES.some((p) => !p.addressed),
    "no unaddressed lines at all",
  );
});

test("the fixture covers the betty-leave command and plain non-hotword speech", () => {
  assert.ok(PHRASES.some((p) => p.hotwords.includes("betty leave")));
  assert.ok(PHRASES.some((p) => p.hotwords.length === 0));
});

test("voices rotate over distinct Kokoro speaker ids", () => {
  assert.ok(VOICES.length >= 2);
  const sids = VOICES.map((v) => v.sid);
  const names = VOICES.map((v) => v.name);
  assert.equal(new Set(sids).size, sids.length);
  assert.equal(new Set(names).size, names.length);
  for (const voice of VOICES) {
    assert.equal(typeof voice.sid, "number");
    assert.match(voice.name, /^[a-z]{2}_[a-z]+$/);
  }
});
