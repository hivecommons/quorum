#!/usr/bin/env bash
# Fetches the pinned smart-turn v3.2 CPU ONNX export (BSD-2-Clause) and verifies its SHA-256.
# Usage: scripts/smart-turn/fetch-model.sh <out-dir>
set -euo pipefail
out=${1:?usage: fetch-model.sh OUTDIR}
mkdir -p "$out"
url="https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx"
sha="2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f"
file="$out/smart-turn-v3.2-cpu.onnx"
if [ ! -f "$file" ]; then
  # The fetch runs only on a cold layer cache (#511), but a single transient error from
  # the model host (e.g. an HTTP 504) then fails the whole CI smart-turn job for whatever
  # commit is being checked (#552). Retry transient server errors and one-off network
  # faults; the SHA-256 check below still fails the build on any corrupted download.
  curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors "$url" -o "$file"
fi
if command -v sha256sum >/dev/null; then
  echo "$sha  $file" | sha256sum -c -
else
  echo "$sha  $file" | shasum -a 256 -c -
fi
