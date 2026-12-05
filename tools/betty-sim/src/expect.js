/**
 * Per-line expectations and the end-of-run scorecard.
 *
 * A step may declare `expectation: {reply: "yes"|"no"|"eventual", by_s: N}`:
 * - `yes`      a reply is expected within N seconds and the runner waits for it before the next
 *              scheduled step (the room pauses, like a person waiting for an answer);
 * - `eventual` a reply is expected within N seconds but the conversation keeps moving;
 * - `no`       silence is expected for N seconds; a reply is a failure.
 *
 * "Reply" means a chat message in TEXT_CHANNEL_ID from someone other than the simulator's own
 * bots, the same signal `wait_for_reply_ms` has always used. Scoring and formatting are pure
 * functions here so they are testable without Discord.
 */

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Scores one expectation against what the reply window observed. */
export function evaluateExpectation(expectation, outcome) {
  const expectsReply = expectation.reply !== "no";
  if (expectsReply) {
    if (outcome.replied) {
      return { pass: true, detail: `reply after ${seconds(outcome.elapsedMs ?? 0)}` };
    }
    if (outcome.aborted) {
      return { pass: false, detail: "interrupted before a reply" };
    }
    return { pass: false, detail: `no reply within ${expectation.byS} s` };
  }
  if (outcome.replied) {
    const from = outcome.author ? ` from ${outcome.author}` : "";
    return {
      pass: false,
      detail: `unexpected reply${from} after ${seconds(outcome.elapsedMs ?? 0)}`,
    };
  }
  if (outcome.aborted) {
    return { pass: true, detail: "interrupted; silence held so far" };
  }
  return { pass: true, detail: `silence held for ${expectation.byS} s` };
}

/** Builds the scorecard rows from the runner's raw step outcomes. */
export function summarize(rawResults) {
  const lines = rawResults.map((result) => {
    const { pass, detail } = evaluateExpectation(result.expectation, result.outcome);
    return {
      index: result.index,
      speaker: result.speaker,
      text: result.text,
      expectation: result.expectation,
      pass,
      detail,
    };
  });
  const passed = lines.filter((line) => line.pass).length;
  return { scored: lines.length, passed, failed: lines.length - passed, lines };
}

function marker(pass) {
  return pass ? "PASS" : "FAIL";
}

/** Human-readable scorecard. One row per scored line, then a total. */
export function formatScorecard(name, summary, strict = false) {
  const rows = summary.lines.map((line) => {
    const expected = `expected ${line.expectation.reply} within ${line.expectation.byS} s`;
    return `${marker(line.pass)} [${line.index + 1}] ${line.speaker}: ${line.detail} (${expected})`;
  });
  const total = `scorecard ${name}: ${summary.passed}/${summary.scored} lines passed`;
  const failed = summary.failed > 0 ? `, ${summary.failed} failed` : "";
  const verdict = strict ? (summary.failed > 0 ? " STRICT FAIL" : " STRICT PASS") : "";
  return [...rows, `${total}${failed}${verdict}`].join("\n");
}

/**
 * Exit code for a finished run: nonzero when a strict scenario has a failed line. Unscored or
 * non-strict scenarios keep the historical exit 0.
 */
export function exitCodeFor({ strict, summary }) {
  return strict && summary && summary.failed > 0 ? 1 : 0;
}
