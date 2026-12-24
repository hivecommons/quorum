import assert from "node:assert/strict";
import { test } from "node:test";
import { renderScorecard } from "../src/report.js";

const bench = {
  url: "https://secret-host.example",
  fixture: "./fixture",
  rows: [
    {
      condition: "all",
      n: 80,
      wer: 0.099,
      hotwordRecall: 0.694,
      hotwordHits: "100/144",
      addressedNameHits: "44/44",
      roundTripMsP50: 120,
      roundTripMsP95: 340,
    },
  ],
};

const render = () =>
  renderScorecard({ bench, score: "| engine |\n", runUrl: "https://run.example", commit: "abc" });

test("renders the deployed tier's rows next to the local tables", () => {
  const out = render();
  assert.match(out, /\| all \| 80 \| 9\.9% \| 100\/144 \(69\.4%\) \| 44\/44 \| 120 \/ 340 \|/);
  assert.match(out, /\| engine \|/);
  assert.match(out, /https:\/\/run\.example at `abc`/);
});

test("never publishes the service URL", () => {
  assert.doesNotMatch(render(), /secret-host/);
});
