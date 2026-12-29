#!/usr/bin/env bash
# Convert a consented real-audio recording into the phrase-*.raw fixture that
# ../score.py scores. See README.md in this directory for the recording guide.
#
# Usage: prepare.sh <recording-dir> <fixture-dir>
#
# <recording-dir> holds CONSENT.md, manifest.json, transcript.jsonl and one
# WAV per case (case-<n>-<name>.wav). <fixture-dir> receives phrase-NN.raw,
# one file per complete utterance, cut at the utterance boundaries from
# transcript.jsonl: mono 16 kHz signed 16-bit little-endian PCM, no header.
#
# Refuses to continue when: CONSENT.md is missing, a WAV is not 16-bit PCM,
# a transcript entry falls outside its case, <fixture-dir> already holds
# phrase-*.raw files, or ffmpeg/ffprobe/jq are absent.

set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <recording-dir> <fixture-dir>" >&2
  exit 2
fi

RECORDING=$1
FIXTURE=$2

for tool in ffmpeg ffprobe jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "refusing: $tool is not installed" >&2
    exit 1
  fi
done

if [ ! -f "$RECORDING/CONSENT.md" ]; then
  echo "refusing: $RECORDING/CONSENT.md is missing; a fixture without recorded consent is not scored" >&2
  exit 1
fi
for required in manifest.json transcript.jsonl; do
  if [ ! -f "$RECORDING/$required" ]; then
    echo "refusing: $RECORDING/$required is missing" >&2
    exit 1
  fi
done

# score.py scores every phrase-*.raw it finds, so phrases left from an earlier
# run would be mixed into this one.
if compgen -G "$FIXTURE/phrase-*.raw" >/dev/null; then
  echo "refusing: $FIXTURE already holds phrase-*.raw files; remove them or use an empty directory" >&2
  exit 1
fi

mkdir -p "$FIXTURE"

wav_duration() {
  ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "$1"
}

wav_format_ok() {
  # The source may be any sample rate or channel count, but it must be
  # 16-bit PCM in a WAV container; anything else is a bad fixture.
  local codec sample_fmt
  codec=$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name -of default=noprint_wrappers=1:nokey=1 "$1")
  sample_fmt=$(ffprobe -v error -select_streams a:0 -show_entries stream=sample_fmt -of default=noprint_wrappers=1:nokey=1 "$1")
  [ "$codec" = "pcm_s16le" ] && [ "$sample_fmt" = "s16" ]
}

# Case order follows the manifest, so phrase numbering is stable.
mapfile -t CASE_FILES < <(jq -r '.cases[].file' "$RECORDING/manifest.json")

for case_file in "${CASE_FILES[@]}"; do
  if [ ! -f "$RECORDING/$case_file" ]; then
    echo "refusing: manifest lists $case_file but it is not in $RECORDING" >&2
    exit 1
  fi
  if ! wav_format_ok "$RECORDING/$case_file"; then
    echo "refusing: $case_file is not 16-bit PCM WAV; re-record or re-export it" >&2
    exit 1
  fi
done

n=0
for case_file in "${CASE_FILES[@]}"; do
  duration=$(wav_duration "$RECORDING/$case_file")
  while IFS=$'\t' read -r utterance start end; do
    if awk -v s="$start" -v e="$end" 'BEGIN { exit !(e > s) }'; then :; else
      echo "refusing: $utterance has start=$start end=$end; end must be after start" >&2
      exit 1
    fi
    if awk -v e="$end" -v d="$duration" 'BEGIN { exit !(e <= d + 0.05) }'; then :; else
      echo "refusing: $utterance ends at ${end}s but $case_file is only ${duration}s long" >&2
      exit 1
    fi
    n=$((n + 1))
    out=$(printf 'phrase-%02d.raw' "$n")
    # -nostdin: the loop reads the transcript on stdin, which ffmpeg would consume.
    ffmpeg -nostdin -v error -i "$RECORDING/$case_file" -ss "$start" -to "$end" \
      -ac 1 -ar 16000 -f s16le "$FIXTURE/$out"
    bytes=$(wc -c <"$FIXTURE/$out" | tr -d ' ')
    if [ "$bytes" -lt 320 ] || [ $((bytes % 2)) -ne 0 ]; then
      echo "refusing: $out is ${bytes} bytes; expected even and at least one 16 ms frame" >&2
      exit 1
    fi
    echo "$out  <- $case_file [$start..$end] $utterance"
  done < <(jq -r 'select(.case_file == $c) | [.utterance, (.start | tostring), (.end | tostring)] | @tsv' \
    --arg c "$case_file" "$RECORDING/transcript.jsonl")
done

if [ "$n" -eq 0 ]; then
  echo "refusing: transcript.jsonl produced no utterances" >&2
  exit 1
fi
echo "wrote $n phrases to $FIXTURE; score with:"
echo "  SMART_TURN_MODEL=./smart-turn-v3.2-cpu.onnx python ../score.py $FIXTURE --json c1-real.json"
