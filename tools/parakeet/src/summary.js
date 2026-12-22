// The scorecard's per-condition accuracy columns, shared by score.js (local engines) and
// bench-http.js (any OpenAI-compatible endpoint, including the deployed realtime tier), so a
// production bench reports the same numbers the local scorecard does, the same way.
import { hotwordRecall, wordErrorRate } from "./text.js";

/**
 * Summarize one condition's transcriptions. `items` are {ref, hyp, hotwords?, addressed?}:
 * `ref` the reference text, `hyp` what the engine or service returned. Returns the scorecard
 * columns for that slice: clip count, word error rate, hotword recall, and "Betty" recall on
 * addressed lines.
 */
export function summarizeCondition(items) {
  const hw = hotwordRecall(items.map((i) => ({ hyp: i.hyp, hotwords: i.hotwords ?? [] })));
  const addressed = items.filter((i) => i.addressed);
  const name = hotwordRecall(addressed.map((i) => ({ hyp: i.hyp, hotwords: ["Betty"] })));
  return {
    n: items.length,
    wer: wordErrorRate(items.map((i) => ({ ref: i.ref, hyp: i.hyp }))),
    hotwordRecall: hw.recall,
    hotwordHits: `${hw.hits}/${hw.expected}`,
    addressedNameRecall: name.recall,
    addressedNameHits: `${name.hits}/${name.expected}`,
  };
}
