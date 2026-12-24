// The scorecard the parakeet-bench workflow publishes: bench-http.js's JSON for the deployed tier
// as a Markdown table, followed by score.js's tables for the local engines. The service URL in the
// bench output comes from a repository secret, so it is deliberately left out.
//
// Usage: node src/report.js bench.json score.md <run-url> <commit>
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const pct = (x) => `${(100 * x).toFixed(1)}%`;

/** `bench` is `bench-http.js --condition all` output; `score` is score.js's Markdown. */
export function renderScorecard({ bench, score, runUrl, commit }) {
  return [
    "## Parakeet adoption bench (#205, step 1)",
    "",
    `Run: ${runUrl} at \`${commit}\`. Synthetic fixture.`,
    "",
    "### Deployed realtime tier (production prompt and hotwords)",
    "",
    '| condition | clips | WER | hotword recall | "Betty" on addressed lines | round trip p50 / p95 ms |',
    "| --- | --- | --- | --- | --- | --- |",
    ...bench.rows.map(
      (r) =>
        `| ${r.condition} | ${r.n} | ${pct(r.wer)} | ${r.hotwordHits} (${pct(r.hotwordRecall)}) | ${r.addressedNameHits} | ${r.roundTripMsP50} / ${r.roundTripMsP95} |`,
    ),
    "",
    "### Local engines on the same fixture (runner CPU, no prompt)",
    "",
    score.trim(),
    "",
    "WER and recall compare across the two tables; timings do not (different machines).",
    "",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [benchPath, scorePath, runUrl, commit] = process.argv.slice(2);
  process.stdout.write(
    renderScorecard({
      bench: JSON.parse(readFileSync(benchPath, "utf8")),
      score: readFileSync(scorePath, "utf8"),
      runUrl,
      commit,
    }),
  );
}
