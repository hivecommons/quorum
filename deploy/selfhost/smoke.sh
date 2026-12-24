#!/usr/bin/env bash
# Smoke-tests the self-host recipe the way scripts/smoke.mjs tests the release bundle: bring the
# compose project up on random ports with random tokens, then check both services against the
# shapes docs/contract.md fixes - POST /v1/audio/transcriptions (multipart, X-API-Key, the
# `prompt` and `hotwords` fields, a JSON answer with a `text` string) and POST /v1/audio/speech
# (JSON request, X-API-Key, non-empty even-length PCM), plus a 401 on each without the key.
# Needs docker compose, curl and coreutils; nothing else. Tears the project down afterwards.
set -euo pipefail
cd "$(dirname "$0")"

fail() {
  echo "selfhost smoke: FAIL $*" >&2
  # The EXIT trap tears the project down, so this is the last chance to see why it failed.
  docker compose -p "${PROJECT:-quorum-selfhost-smoke}" logs --no-color >&2 2>/dev/null || true
  exit 1
}

rand() { head -c 16 /dev/urandom | od -An -tx1 | tr -d " \n"; }

STT_TOKEN="smoke-stt-$(rand)"
TTS_TOKEN="smoke-tts-$(rand)"
STT_PORT=$((18000 + RANDOM % 1000))
TTS_PORT=$((19000 + RANDOM % 1000))
# Pin the bind so a developer's own .env cannot move the ports off the curled address; the
# recipe's default is the same loopback.
STT_BIND=127.0.0.1
TTS_BIND=127.0.0.1
export STT_TOKEN STT_PORT TTS_TOKEN TTS_PORT STT_BIND TTS_BIND
export TTS_API_KEYS="[\"$TTS_TOKEN\"]"

PROJECT=quorum-selfhost-smoke
out=$(mktemp -d)
cleanup() {
  docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$out"
}
trap cleanup EXIT

# Little-endian `bytes` of `value`, for the WAV header below.
le() {
  local v=$1 n=$2 i hex
  for ((i = 0; i < n; i++)); do
    hex=$(printf "%02x" $((v & 255)))
    printf "\x$hex"
    v=$((v >> 8))
  done
}

# One second of 16 kHz mono s16le silence - the container shape quorum sends. The clip has no
# speech, so the assertion below is the endpoint's contract shape, not the transcript's content.
make_wav() {
  local rate=16000 data=$((16000 * 2)) # s16le mono: 2 bytes a sample
  {
    printf "RIFF"
    le $((36 + data)) 4
    printf "WAVE"
    printf "fmt "
    le 16 4 # PCM chunk size
    le 1 2 # audio format: PCM
    le 1 2 # channels
    le "$rate" 4
    le $((rate * 2)) 4 # byte rate
    le 2 2 # block align
    le 16 2 # bits a sample
    printf "data"
    le "$data" 4
    head -c "$data" /dev/zero
  } > "$1"
}

echo "selfhost smoke: bringing the recipe up (stt :$STT_PORT, tts :$TTS_PORT)"
docker compose -p "$PROJECT" up -d --wait || fail "compose up --wait (service logs follow)"

make_wav "$out/silence.wav"

# STT: the contract shape, key on and key off.
code=$(curl -sS -o "$out/stt.json" -w "%{http_code}" -X POST \
  "http://127.0.0.1:$STT_PORT/v1/audio/transcriptions" \
  -H "X-API-Key: $STT_TOKEN" \
  -F "file=@$out/silence.wav;type=audio/wav" \
  --form-string model=whisper-1 \
  --form-string temperature=0 \
  --form-string response_format=json \
  --form-string "prompt=smoke test" \
  --form-string "hotwords=smoke")
[ "$code" = 200 ] || fail "transcriptions answered $code (wanted 200): $(cat "$out/stt.json")"
grep -q '"text"' "$out/stt.json" || fail "no text field in the answer: $(cat "$out/stt.json")"
echo "selfhost smoke: transcriptions ok ($(wc -c < "$out/stt.json") bytes of json)"

code=$(curl -sS -o /dev/null -w "%{http_code}" -X POST \
  "http://127.0.0.1:$STT_PORT/v1/audio/transcriptions" \
  -F "file=@$out/silence.wav;type=audio/wav" \
  --form-string model=whisper-1)
[ "$code" = 401 ] || fail "transcriptions without a key answered $code (wanted 401)"

# TTS: the contract shape, key on and key off.
body='{"model":"tts-1","input":"Self-host smoke test.","voice":"af_heart","response_format":"pcm"}'
code=$(curl -sS -o "$out/speech.pcm" -w "%{http_code}" -X POST \
  "http://127.0.0.1:$TTS_PORT/v1/audio/speech" \
  -H "X-API-Key: $TTS_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary "$body")
[ "$code" = 200 ] || fail "speech answered $code (wanted 200)"
bytes=$(wc -c < "$out/speech.pcm")
[ "$bytes" -gt 0 ] || fail "speech returned no audio"
[ $((bytes % 2)) -eq 0 ] || fail "speech returned $bytes bytes: odd, so not s16le"
echo "selfhost smoke: speech ok ($bytes bytes of pcm)"

code=$(curl -sS -o /dev/null -w "%{http_code}" -X POST \
  "http://127.0.0.1:$TTS_PORT/v1/audio/speech" \
  -H "Content-Type: application/json" \
  --data-binary "$body")
[ "$code" = 401 ] || fail "speech without a key answered $code (wanted 401)"

echo "selfhost smoke: PASS"
