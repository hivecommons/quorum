#!/usr/bin/env bash
# Run the realistic conference-call batteries against live Betty and write a PASS/FAIL report.
#
# Unlike the 1:1 campaign (which requires a room holding only the sim and Betty), these batteries
# are multi-person: the operator and other humans may be in the room. Each scenario is scored by
# its own per-line expectations, so extra people do not invalidate the run.
#
# Usage:
#   scripts/run-realistic.sh [env-file] [scenario-name ...]
#
#   env-file       defaults to ~/.config/betty-sim/discord.env
#   scenario-name  file stem under scenarios/realistic/ (e.g. standup-2); default: every scenario
#
# Results: $RESULTS_DIR (default /tmp/betty-sim/results/realistic)/<timestamp>/report.md
set -u

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
TOOL_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
SCEN_DIR="$TOOL_DIR/scenarios/realistic"
ENV_FILE=${1:-$HOME/.config/betty-sim/discord.env}
if [ $# -gt 0 ]; then shift; fi
OUT_DIR=${RESULTS_DIR:-/tmp/betty-sim/results/realistic}
TS=$(date +%Y%m%dT%H%M%S)
RUN_DIR="$OUT_DIR/$TS"
mkdir -p "$RUN_DIR"
REPORT="$RUN_DIR/report.md"

if [ ! -f "$ENV_FILE" ]; then
  echo "run-realistic: env file not found: $ENV_FILE" >&2
  exit 2
fi

SCENARIOS=()
if [ $# -gt 0 ]; then
  for name in "$@"; do SCENARIOS+=("$SCEN_DIR/$name.json"); done
else
  for scen in "$SCEN_DIR"/*.json; do SCENARIOS+=("$scen"); done
fi

{
  echo "# realistic betty-sim batteries - $TS"
  echo
  echo "env: $ENV_FILE"
  echo "command: node $TOOL_DIR/bin/betty-sim.js --env <env> --scenario <file> --confirm"
  echo
} > "$REPORT"

overall=0
for scen in "${SCENARIOS[@]}"; do
  name=$(basename "$scen" .json)
  log="$RUN_DIR/$name.log"
  if [ ! -f "$scen" ]; then
    echo "## $name - MISSING ($scen)" >> "$REPORT"
    overall=1
    continue
  fi
  echo "running $name ..."
  node "$TOOL_DIR/bin/betty-sim.js" --env "$ENV_FILE" --scenario "$scen" --confirm >"$log" 2>&1
  code=$?
  score=$(grep -E '^scorecard ' "$log" | tail -1)
  if [ -z "$score" ]; then score="scorecard unavailable (see $log)"; fi
  if [ "$code" -eq 0 ]; then verdict=PASS; else verdict=FAIL; overall=1; fi
  {
    echo "## $name - $verdict (exit $code)"
    echo
    echo '```'
    echo "$score"
    grep -E '^(PASS|FAIL) \[' "$log" | sed 's/^/  /'
    echo '```'
    echo
    echo "log: $log"
    echo
  } >> "$REPORT"
done

if [ "$overall" -eq 0 ]; then
  echo "## Overall: PASS" >> "$REPORT"
else
  echo "## Overall: FAIL" >> "$REPORT"
fi

echo "report: $REPORT"
exit "$overall"
