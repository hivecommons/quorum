# Contributing to Quorum

Every commit must carry a Developer Certificate of Origin sign-off (`git commit -s`), certifying you have the right to submit the change under the project license. See https://developercertificate.org/.

Open an issue before large changes. Keep pull requests focused, with tests for new behaviour.

## Finding something to work on

- Issues labelled [`good first issue`](https://github.com/hivecommons/quorum/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) are scoped for a first PR; [`help wanted`](https://github.com/hivecommons/quorum/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) issues are open to anyone.
- Not sure where to start, or want to check an approach before writing code? Ask in the [Hive Commons Discord](https://hivecommons.dev/discord) or bring it to the biweekly [Hive Commons community meeting](https://docs.hivecommons.dev/docs/community/meetings).

## Before you open a pull request

- Run the checks in [README.md, Local development](README.md#local-development): `npm run lint`, `npm run typecheck`, `npm run test:coverage` (on `src/`: 90% lines, branches, functions and statements overall, and every file at least 90% lines, functions and statements and 70% branches), `npm run build` and `npm run smoke`. CI runs the same checks, the DCO check and the AI-credit check on every commit.
- Commit messages must not credit an AI tool: no `Co-Authored-By:`, `Assisted-by:` or `Generated with` line naming one, and no sign-off naming one. A squash merge copies such a line onto the default branch, where it can no longer be removed. The `ai-credit` CI check ([`.github/workflows/ai-credit-check.yml`](.github/workflows/ai-credit-check.yml), job `No AI credit lines in commits`) reads the commits of every pull request and fails when one carries such a line; its log and the run summary name the commit and the line and print the commands that rewrite the commit messages in place. `Co-authored-by` lines for people are welcome and are not affected.
- Changes under `tools/` also run `npm run test:tools`, the betty-sim and parakeet unit tests CI runs (the smart-turn Python tests run separately, see [tools/smart-turn/README.md](tools/smart-turn/README.md)), and `npm run check:tools`: every logic module there (each tool's `src/`, the parakeet top-level scripts and `tools/smart-turn/*.py`) needs a test that imports it, every shell script there needs a test that runs it, or either has an explicit, commented allowlist entry in `scripts/check-tools-test-coverage.mjs`.
- Tools, events and the hive API are fixed in [docs/contract.md](docs/contract.md) (`quorum.contract/v1`), which hive and Spektacular build against. A change to any of them updates that file in the same pull request. The contract evolves additively: a new env-gated feature a consumer cannot discover otherwise also adds a `capabilities` entry to `GET /healthz` (see [docs/contract.md, Capabilities](docs/contract.md#capabilities)) in the same pull request, so out-of-repo consumers feature-detect instead of tracking quorum versions.
