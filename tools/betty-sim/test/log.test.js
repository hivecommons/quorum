import assert from "node:assert/strict";
import test from "node:test";
import { createLogger } from "../src/log.js";

// Captures both streams for the duration of the callback, like cli.test.js does.
function captureConsole(run) {
  const out = [];
  const err = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => out.push(args.join(" "));
  console.error = (...args) => err.push(args.join(" "));
  try {
    run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { out, err };
}

test("info and warn go to stdout with the level padded to five columns", () => {
  const { out, err } = captureConsole(() => {
    const logger = createLogger();
    logger.info("joining the channel");
    logger.warn("transcript lagging");
  });
  assert.deepEqual(err, []);
  assert.equal(out.length, 2);
  assert.match(out[0], /^\S+ INFO  joining the channel$/);
  assert.match(out[1], /^\S+ WARN  transcript lagging$/);
});

test("error goes to stderr, not stdout", () => {
  const { out, err } = captureConsole(() => {
    createLogger().error("discord closed the voice socket");
  });
  assert.deepEqual(out, []);
  assert.equal(err.length, 1);
  assert.match(err[0], /^\S+ ERROR discord closed the voice socket$/);
});

test("debug is silent unless the logger is created with debug enabled", () => {
  const { out } = captureConsole(() => {
    createLogger().debug("quiet by default");
    createLogger({ debug: true }).debug("shown when enabled");
  });
  assert.equal(out.length, 1);
  assert.match(out[0], /^\S+ DEBUG shown when enabled$/);
});
