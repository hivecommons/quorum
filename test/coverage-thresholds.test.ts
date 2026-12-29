import { describe, expect, it } from "vitest";
import config, { COVERAGE_THRESHOLD_PERCENT } from "../vitest.config.js";

// The CI test job's "Coverage summary" step prints all four v8 metrics — lines, branches,
// functions, statements — into the job summary, but a metric only fails the build when the
// thresholds block in vitest.config.ts names it (#431). Before the block named functions and
// statements, a handful of never-invoked helpers could keep the lines percentage above the
// gate while functions coverage dropped well below it. These checks hold the thresholds to
// the full reported set, so no metric can silently go back to being display-only.

const METRICS = ["lines", "branches", "functions", "statements"] as const;

describe("vitest coverage thresholds", () => {
  it("gates every metric the coverage summary reports, at the shared threshold", () => {
    const thresholds = config.test?.coverage?.thresholds;
    expect(thresholds).toBeDefined();
    for (const metric of METRICS) {
      expect(thresholds?.[metric], `${metric} threshold`).toBe(COVERAGE_THRESHOLD_PERCENT);
    }
  });
});
