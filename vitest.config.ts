import { defineConfig } from "vitest/config";

// Every metric the CI "Coverage summary" step reports must also appear in the thresholds
// block below: a metric the block does not name is display-only, so a head with
// never-invoked functions can pass the lines gate (#431).
export const COVERAGE_THRESHOLD_PERCENT = 90;

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 15_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The executable entry only wires process signals and exit codes to cli.main, which is tested
      // directly; scripts/smoke.mjs asserts that wiring against the built bundle.
      exclude: ["src/bin.ts"],
      reporter: ["text", "json-summary", "lcov"],
      thresholds: {
        lines: COVERAGE_THRESHOLD_PERCENT,
        branches: COVERAGE_THRESHOLD_PERCENT,
        functions: COVERAGE_THRESHOLD_PERCENT,
        statements: COVERAGE_THRESHOLD_PERCENT,
      },
    },
  },
});
