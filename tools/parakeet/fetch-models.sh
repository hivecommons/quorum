#!/usr/bin/env bash
# Download the pinned models for the Parakeet spike into DIR (default: ./models), checking every
# download's SHA-256. Nothing here is committed to the repository.
#
#   parakeet  Parakeet TDT 0.6B v3, int8 ONNX export (CC-BY-4.0, NVIDIA)  ~672 MB download
#   whisper   Whisper base.en ONNX export (MIT, OpenAI), the baseline      ~292 MB download
#   kokoro    Kokoro v0.19 TTS (Apache-2.0), only to build the synthetic fixture  ~320 MB
#
# parakeet and whisper come from fixed commits of the publisher's Hugging Face repositories: the
# sherpa-onnx release archives are replaced in place (Parakeet's on 2026-12-14 and 2026-12-25), so
# a checksum on one of those stops matching. Kokoro is only published in full as such an archive;
# if it is ever replaced, the check below fails and nothing is unpacked. README, "Model pins",
# has the evidence for each pin and how to move one.
#
# Usage: ./fetch-models.sh [DIR] [parakeet|whisper|kokoro ...]
set -euo pipefail

dir="${1:-./models}"
shift || true
wanted=("$@")
if [ ${#wanted[@]} -eq 0 ]; then
  wanted=(parakeet whisper kokoro)
fi

hf="https://huggingface.co/csukuangfj"

# download URL FILE SHA256
download() {
  curl -fsSL --retry 3 -o "$2" "$1"
  echo "$3  $2" | sha256sum -c -
}

mkdir -p "$dir"
for name in "${wanted[@]}"; do
  case "$name" in
    parakeet) model="sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8" ;;
    whisper) model="sherpa-onnx-whisper-base.en" ;;
    kokoro) model="kokoro-en-v0_19" ;;
    *)
      echo "unknown model: $name (want parakeet, whisper or kokoro)" >&2
      exit 2
      ;;
  esac
  if [ -d "$dir/$model" ]; then
    echo "$name: $dir/$model already present"
    continue
  fi
  echo "$name: downloading $model"
  # Moved into place only once every file has passed, so a failed run leaves no half a model.
  partial="$dir/.partial-$model"
  rm -rf "$partial"
  mkdir -p "$partial/$model"
  case "$name" in
    parakeet)
      base="$hf/$model/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0"
      download "$base/encoder.int8.onnx" "$partial/$model/encoder.int8.onnx" 75746d7d8c3c386eb12e4a853f97bc821c577f2635aba078777ed3466c5dfd2f
      download "$base/decoder.int8.onnx" "$partial/$model/decoder.int8.onnx" 0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5
      download "$base/joiner.int8.onnx" "$partial/$model/joiner.int8.onnx" cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98
      download "$base/tokens.txt" "$partial/$model/tokens.txt" d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d
      ;;
    whisper)
      base="$hf/$model/resolve/59eea950fc76df2453efb57e6c0fd334548e8ffe"
      download "$base/base.en-encoder.onnx" "$partial/$model/base.en-encoder.onnx" f7eebd67fd79ede97c822439a3d88035ec26ac573db5e8a2a5dd45027e39c22c
      download "$base/base.en-decoder.onnx" "$partial/$model/base.en-decoder.onnx" 4f49d5d76f95e6f6da717e3d50e271f21fd2ecac10b7dc566ba6b14924c68792
      download "$base/base.en-tokens.txt" "$partial/$model/base.en-tokens.txt" 306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930
      ;;
    kokoro)
      archive="$partial/$model.tar.bz2"
      download "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$model.tar.bz2" \
        "$archive" 912804855a04745fa77a30be545b3f9a5d15c4d66db00b88cbcd4921df605ac7
      # Python's tarfile, so hosts without the bzip2 binary can unpack it too.
      python3 -c 'import sys, tarfile; tarfile.open(sys.argv[1], "r:bz2").extractall(sys.argv[2])' \
        "$archive" "$partial"
      ;;
  esac
  mv "$partial/$model" "$dir/$model"
  rm -rf "$partial"
done
