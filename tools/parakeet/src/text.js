// Scoring helpers: text normalisation, word error rate and hotword recall.

/**
 * Lower-case, turn hyphens and slashes into spaces, drop other punctuation and collapse
 * whitespace, so "Quorum-companion," and "quorum companion" compare equal. Apostrophes inside
 * words are kept ("don't").
 */
export function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[-/]/g, " ")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/(^|\s)'+|'+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function words(text) {
  const n = normalize(text);
  return n === "" ? [] : n.split(" ");
}

/** Word-level edit distance between reference and hypothesis word lists. */
export function editDistance(ref, hyp) {
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) {
      const sub = prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1);
      cur.push(Math.min(sub, prev[j] + 1, cur[j - 1] + 1));
    }
    prev = cur;
  }
  return prev[hyp.length];
}

/**
 * Corpus word error rate: total edits over total reference words, so long phrases weigh more
 * than short ones (the usual definition, and what jiwer reports).
 */
export function wordErrorRate(pairs) {
  let edits = 0;
  let total = 0;
  for (const { ref, hyp } of pairs) {
    const r = words(ref);
    edits += editDistance(r, words(hyp));
    total += r.length;
  }
  return total === 0 ? 0 : edits / total;
}

/** True when the hotword's words appear, in order and adjacent, in the hypothesis. */
export function containsHotword(hyp, hotword) {
  const h = ` ${normalize(hyp)} `;
  return h.includes(` ${normalize(hotword)} `);
}

/** Hits and expected counts per hotword over a set of {hyp, hotwords} results. */
export function hotwordRecall(results) {
  const per = new Map();
  for (const { hyp, hotwords } of results) {
    for (const hw of hotwords) {
      const e = per.get(hw) ?? { hits: 0, expected: 0 };
      e.expected += 1;
      if (containsHotword(hyp, hw)) {
        e.hits += 1;
      }
      per.set(hw, e);
    }
  }
  let hits = 0;
  let expected = 0;
  for (const e of per.values()) {
    hits += e.hits;
    expected += e.expected;
  }
  return { hits, expected, recall: expected === 0 ? 1 : hits / expected, per };
}

/** Value at quantile q (0..1) of a numeric list, nearest-rank. */
export function quantile(values, q) {
  if (values.length === 0) {
    return NaN;
  }
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
  return s[idx];
}
