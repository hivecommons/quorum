import assert from "node:assert/strict";
import test from "node:test";
import { createLogger } from "../src/log.js";

// createLogger writes to the real console streams; swap them out to capture the lines.
function captureConsole() {
  const lines = { out: [], err: [] };
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (line) => lines.out.push(line);
  console.error = (line) => lines.err.push(line);
  return {
    lines,
    restore() {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

test("info and warn go to stdout with the level padded to five columns", () => {
  const captured = captureConsole();
  try {
    const log = createLogger();
    log.info("joined the channel");
    log.warn("slow TTS");
    assert.equal(captured.lines.out.length, 2);
    assert.match(captured.lines.out[0], /^\S+ INFO {2}joined the channel$/);
    assert.match(captured.lines.out[1], /^\S+ WARN {2}slow TTS$/);
    assert.deepEqual(captured.lines.err, []);
  } finally {
    captured.restore();
  }
});

test("error goes to stderr", () => {
  const captured = captureConsole();
  try {
    createLogger().error("connection lost");
    assert.deepEqual(captured.lines.out, []);
    assert.equal(captured.lines.err.length, 1);
    assert.match(captured.lines.err[0], /^\S+ ERROR connection lost$/);
  } finally {
    captured.restore();
  }
});

test("debug is silent unless the logger is created with debug", () => {
  const captured = captureConsole();
  try {
    createLogger().debug("planning step 2");
    assert.deepEqual(captured.lines.out, []);
    assert.deepEqual(captured.lines.err, []);

    createLogger({ debug: true }).debug("planning step 2");
    assert.equal(captured.lines.out.length, 1);
    assert.match(captured.lines.out[0], /^\S+ DEBUG planning step 2$/);
  } finally {
    captured.restore();
  }
});

test("every line starts with an ISO-8601 timestamp", () => {
  const captured = captureConsole();
  try {
    const log = createLogger({ debug: true });
    log.info("a");
    log.warn("b");
    log.error("c");
    log.debug("d");
    const all = [...captured.lines.out, ...captured.lines.err];
    assert.equal(all.length, 4);
    for (const line of all) {
      assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
    }
  } finally {
    captured.restore();
  }
});
