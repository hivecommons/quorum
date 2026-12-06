import { readFileSync } from "node:fs";

/**
 * Scenario files are ordered step lists. Order is the file order, always: the tool executes
 * steps[0], steps[1], ... without reordering, so a scenario reads top to bottom like a script.
 */

export const MODES = new Set(["voice", "chat"]);
export const EXPECT_REPLIES = new Set(["yes", "no", "eventual"]);
const TOP_KEYS = new Set(["name", "description", "strict", "noise_snr_db", "speakers", "steps"]);
const SPEAKER_KEYS = new Set(["name", "nickname", "voice"]);
const STEP_KEYS = new Set([
  "speaker",
  "mode",
  "text",
  "delay_ms",
  "wait_for_reply_ms",
  "overlap",
  "interrupt_ms",
  "mumble",
  "filler",
  "expectation",
]);
const EXPECTATION_KEYS = new Set(["reply", "by_s"]);
const DEFAULT_VOICE = "af_heart";
const MAX_NICKNAME = 32;

export class ScenarioError extends Error {}

function fail(where, message) {
  throw new ScenarioError(`${where}: ${message}`);
}

function object(value, where) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(where, "must be a JSON object");
  }
  return value;
}

function knownKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(where, `unknown key "${key}"`);
  }
}

function nonEmptyString(value, where) {
  if (typeof value !== "string" || value.trim() === "") {
    fail(where, "must be a non-empty string");
  }
  return value;
}

function nonNegativeInt(value, where, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    fail(where, "must be a non-negative integer");
  }
  return value;
}

function boolean(value, where, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    fail(where, "must be a boolean");
  }
  return value;
}

function positiveNumber(value, where) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    fail(where, "must be a positive number of seconds");
  }
  return value;
}

/** SNR bounds for the noise bed: below -10 dB is mostly noise, above 60 dB is inaudible. */
const MIN_SNR_DB = -10;
const MAX_SNR_DB = 60;

function snrDb(value, where) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < MIN_SNR_DB ||
    value > MAX_SNR_DB
  ) {
    fail(where, `must be a number of dB from ${MIN_SNR_DB} to ${MAX_SNR_DB}`);
  }
  return value;
}

function parseExpectation(raw, where) {
  if (raw === undefined) return undefined;
  object(raw, where);
  knownKeys(raw, EXPECTATION_KEYS, where);
  if (!EXPECT_REPLIES.has(raw.reply)) {
    fail(`${where}.reply`, 'must be "yes", "no" or "eventual"');
  }
  const byS = positiveNumber(raw.by_s, `${where}.by_s`);
  return { reply: raw.reply, byS };
}

function parseSpeakers(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail("speakers", "must be a non-empty array");
  }
  const seen = new Set();
  return raw.map((entry, i) => {
    const where = `speakers[${i}]`;
    object(entry, where);
    knownKeys(entry, SPEAKER_KEYS, where);
    const name = nonEmptyString(entry.name, `${where}.name`);
    if (seen.has(name)) fail(`${where}.name`, `duplicate speaker "${name}"`);
    seen.add(name);
    const nickname =
      entry.nickname === undefined ? name : nonEmptyString(entry.nickname, `${where}.nickname`);
    if (nickname.length > MAX_NICKNAME) {
      fail(`${where}.nickname`, `must be at most ${MAX_NICKNAME} characters (Discord's limit)`);
    }
    const voice =
      entry.voice === undefined ? DEFAULT_VOICE : nonEmptyString(entry.voice, `${where}.voice`);
    return { name, nickname, voice };
  });
}

function parseSteps(raw, speakerNames) {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail("steps", "must be a non-empty array");
  }
  return raw.map((entry, i) => {
    const where = `steps[${i}]`;
    object(entry, where);
    knownKeys(entry, STEP_KEYS, where);
    const speaker = nonEmptyString(entry.speaker, `${where}.speaker`);
    if (!speakerNames.has(speaker)) {
      fail(`${where}.speaker`, `"${speaker}" is not declared in speakers`);
    }
    if (!MODES.has(entry.mode)) {
      fail(`${where}.mode`, 'must be "voice" or "chat"');
    }
    const overlap = boolean(entry.overlap, `${where}.overlap`, false);
    const interruptMs = nonNegativeInt(entry.interrupt_ms, `${where}.interrupt_ms`, 0);
    if (overlap && interruptMs > 0) {
      fail(where, "overlap and interrupt_ms cannot both be set");
    }
    return {
      speaker,
      mode: entry.mode,
      text: nonEmptyString(entry.text, `${where}.text`),
      delayMs: nonNegativeInt(entry.delay_ms, `${where}.delay_ms`, 0),
      waitForReplyMs: nonNegativeInt(entry.wait_for_reply_ms, `${where}.wait_for_reply_ms`, 0),
      overlap,
      interruptMs,
      mumble: boolean(entry.mumble, `${where}.mumble`, false),
      filler: boolean(entry.filler, `${where}.filler`, false),
      expectation: parseExpectation(entry.expectation, `${where}.expectation`),
    };
  });
}

/** Validates a parsed scenario object and returns it in normalized form. */
export function parseScenario(raw) {
  object(raw, "scenario");
  knownKeys(raw, TOP_KEYS, "scenario");
  const name = raw.name === undefined ? "scenario" : nonEmptyString(raw.name, "name");
  if (raw.description !== undefined) nonEmptyString(raw.description, "description");
  const speakers = parseSpeakers(raw.speakers);
  const steps = parseSteps(raw.steps, new Set(speakers.map((s) => s.name)));
  return {
    name,
    description: raw.description,
    strict: boolean(raw.strict, "strict", false),
    noiseSnrDb: snrDb(raw.noise_snr_db, "noise_snr_db"),
    speakers,
    steps,
  };
}

export function parseScenarioText(text, source = "scenario") {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ScenarioError(`${source}: invalid JSON: ${err.message}`);
  }
  try {
    return parseScenario(raw);
  } catch (err) {
    if (err instanceof ScenarioError) {
      throw new ScenarioError(`${source}: ${err.message}`);
    }
    throw err;
  }
}

export function readScenarioFile(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ScenarioError(`cannot read scenario at ${path}: ${err.code ?? err.message}`);
  }
  return parseScenarioText(text, path);
}
