#!/usr/bin/env bash
# Self-test for dco-check.sh: builds throwaway git repos and asserts pass/fail outcomes.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/dco-check.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0

# run_case <name> <expected exit: 0 or 1> <author name> <author email> <commit message>
run_case() {
  local name="$1" want="$2" an="$3" ae="$4" msg="$5"
  local repo="${work}/${name}"
  git init -q "$repo"
  git -C "$repo" -c user.name=base -c user.email=base@example.com commit -q --allow-empty -m base
  local base
  base="$(git -C "$repo" rev-parse HEAD)"
  git -C "$repo" -c user.name="$an" -c user.email="$ae" commit -q --allow-empty -m "$msg"
  local got=0
  (cd "$repo" && bash "$script" "$base" HEAD >/dev/null 2>&1) || got=$?
  if [ "$got" -eq "$want" ]; then
    echo "pass ${name}"
  else
    echo "FAIL ${name}: expected exit ${want}, got ${got}"
    failures=$((failures + 1))
  fi
}

dependabot_name="dependabot[bot]"
dependabot_email="49699333+dependabot[bot]@users.noreply.github.com"

run_case human-matching 0 "Jane Doe" "jane@example.com" \
  "change"$'\n\n'"Signed-off-by: Jane Doe <jane@example.com>"
run_case human-mismatched-email 1 "Jane Doe" "jane@example.com" \
  "change"$'\n\n'"Signed-off-by: Jane Doe <other@example.com>"
run_case human-support-email 1 "Jane Doe" "jane@example.com" \
  "change"$'\n\n'"Signed-off-by: dependabot[bot] <support@github.com>"
run_case dependabot-support-email 0 "$dependabot_name" "$dependabot_email" \
  "build(deps): bump x"$'\n\n'"Signed-off-by: dependabot[bot] <support@github.com>"
run_case dependabot-unsigned 1 "$dependabot_name" "$dependabot_email" \
  "build(deps): bump x"

if [ "$failures" -ne 0 ]; then
  echo "${failures} case(s) failed" >&2
  exit 1
fi
echo "all cases passed"
