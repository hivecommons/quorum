import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // .stryker-tmp holds Stryker's sandbox copies; a crashed or interrupted mutation run
  // leaves them behind, and eslint does not read .gitignore (#374).
  { ignores: ["dist/**", "coverage/**", "node_modules/**", ".stryker-tmp/**"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  // tools/betty-sim is a standalone Node ESM tool (plain .js with its own package.json), so it
  // needs the Node globals explicitly.
  {
    files: ["tools/**/*.js"],
    languageOptions: {
      globals: {
        AbortController: "readonly",
        AbortSignal: "readonly",
        Blob: "readonly",
        Buffer: "readonly",
        FormData: "readonly",
        Request: "readonly",
        URL: "readonly",
        TextEncoder: "readonly",
        clearTimeout: "readonly",
        console: "readonly",
        fetch: "readonly",
        performance: "readonly",
        process: "readonly",
        setTimeout: "readonly",
      },
    },
  },
  // Platform adapters must not import each other: code two adapters share lives in src/ (#65, #79).
  ...["companion", "discord", "vexa"].map((adapter) => ({
    files: [`src/${adapter}/**/*.ts`],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: ["companion", "discord", "vexa"]
            .filter((other) => other !== adapter)
            .map((other) => ({
              group: [`../${other}/*`],
              message: `src/${adapter} must not import from src/${other}; move shared code to src/.`,
            })),
        },
      ],
    },
  })),
);
