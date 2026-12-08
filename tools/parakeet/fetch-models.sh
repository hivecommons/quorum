#!/usr/bin/env bash
# Download the pinned models for the Parakeet spike into DIR (default: ./models) and check each
# archive's SHA-256 before unpacking. Nothing here is committed to the repository.
#
#   parakeet  Parakeet TDT 0.6B v3, int8 ONNX export (CC-BY-4.0, NVIDIA)  ~487 MB download
#   whisper   Whisper base.en ONNX export (MIT, OpenAI), the baseline      ~209 MB download
#   kokoro    Kokoro v0.19 TTS (Apache-2.0), only to build the synthetic fixture  ~320 MB
#
# Usage: ./fetch-models.sh [DIR] [parakeet|whisper|kokoro ...]
set -euo pipefail

dir="${1:-./models}"
shift || true
wanted=("$@")
if [ ${#wanted[@]} -eq 0 ]; then
  wanted=(parakeet whisper kokoro)
fi

base="https://github.com/k2-fsa/sherpa-onnx/releases/download"
declare -A path sha
path[parakeet]="asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"
sha[parakeet]="1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9"
path[whisper]="asr-models/sherpa-onnx-whisper-base.en"
sha[whisper]="475bc7052ce299c007f6d5d5407ba8601f819a2867f6eecee510ed17df581542"
path[kokoro]="tts-models/kokoro-en-v0_19"
sha[kokoro]="912804855a04745fa77a30be545b3f9a5d15c4d66db00b88cbcd4921df605ac7"

mkdir -p "$dir"
for name in "${wanted[@]}"; do
  if [ -z "${path[$name]:-}" ]; then
    echo "unknown model: $name (want parakeet, whisper or kokoro)" >&2
    exit 2
  fi
  target="$dir/$(basename "${path[$name]}")"
  if [ -d "$target" ]; then
    echo "$name: $target already present"
    continue
  fi
  archive="$target.tar.bz2"
  echo "$name: downloading ${path[$name]}.tar.bz2"
  curl -fsSL -o "$archive" "$base/${path[$name]}.tar.bz2"
  echo "${sha[$name]}  $archive" | sha256sum -c -
  # Python's tarfile, so hosts without the bzip2 binary can unpack it too.
  python3 -c 'import sys, tarfile; tarfile.open(sys.argv[1], "r:bz2").extractall(sys.argv[2])' \
    "$archive" "$dir"
  rm -f "$archive"
done
