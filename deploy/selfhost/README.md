# Self-hosting the audio services (STT and TTS)

Standalone quorum needs two audio services for the platforms that do not go through Vexa —
Discord and the companion ([#263](https://github.com/hivecommons/quorum/issues/263)). Without
`QUORUM_TRANSCRIBE_URL`, Discord voice still joins but produces no transcript, and companion
`meeting.join` answers `platform_unavailable` unless `QUORUM_COMPANION_TEXT_SEGMENTS` is set
(a companion that transcribes on the person's own computer needs no transcription service);
without `QUORUM_TTS_URL`, `say` answers
`platform_unavailable` on both. The shared hive cluster runs both
([deploy/base](../base/README.md)), but those endpoints are not open to outsiders. This directory
is the same software packaged for one Docker host, so a second consumer can run the non-Vexa
platforms end to end with no hive infrastructure:

- **STT** — `ghcr.io/hivecommons/vexa-transcription-cpu` (digest-pinned): faster-whisper `small`, int8, on CPU, the model baked in. Port 8000, auth `X-API-Key` = `STT_TOKEN`.
- **TTS** — `ghcr.io/remsky/kokoro-fastapi-cpu` v0.10.0 (digest-pinned): Kokoro-82M on CPU, the model baked in. Port 8880, auth `X-API-Key` = the one entry of `TTS_API_KEYS`.

Both images are multi-arch on the release bundle's matrix (Linux amd64 and arm64) and download
nothing at startup. The STT image is the hivecommons/vexa build the cluster's CPU tier runs —
it supports the `prompt` and `hotwords` form fields, not just upstream Vexa's surface. The pin
test keeps it on exactly the cluster's build, so this tree cannot drift from
[deploy/base](../base/transcription.yaml) silently.

## Run it

```bash
cp .env.example .env    # then fill in the two tokens
docker compose up -d --wait
bash smoke.sh           # checks both services against the contract shapes
```

Budget roughly 2 cores and 2–4 GB RAM for the STT worker (the cluster's CPU tier requests the
same) and about 2 GB for TTS. The STT worker serves ~2 concurrent transcriptions
(`MAX_ACTIVE_REQUESTS=2` on CPU) and answers `503` while busy — quorum retries
(`QUORUM_TRANSCRIBE_MAX_ATTEMPTS`), so that is fine. A TTS sentence costs 0.7–3 s on CPU.

CI runs `smoke.sh` on both architectures whenever this directory changes
([selfhost-smoke](../../.github/workflows/selfhost-smoke.yml)), and weekly to keep the pins
honest — the same arrangement the release bundle's smoke test has.

## Point quorum at it

With the services on the same host as quorum (README, "Running quorum without hive"):

```ini
Environment=QUORUM_TRANSCRIBE_URL=http://127.0.0.1:8000
Environment=QUORUM_TRANSCRIBE_TOKEN_FILE=/etc/quorum/stt-token
Environment=QUORUM_TTS_URL=http://127.0.0.1:8880
Environment=QUORUM_TTS_TOKEN_FILE=/etc/quorum/tts-token
```

`STT_TOKEN` goes in `/etc/quorum/stt-token`; the TTS token (the one entry of `TTS_API_KEYS`)
goes in `/etc/quorum/tts-token`. Both services check the `X-API-Key` header and nothing else,
so keep them on loopback or a network you trust those tokens with, or behind a TLS-terminating
reverse proxy — the same guidance quorum's own `QUORUM_LISTEN` carries. The recipe follows that
guidance by itself: both ports bind `127.0.0.1` (`STT_BIND` / `TTS_BIND` in `.env`), which is
the same-host deployment above. To serve another host, override the bind and put a
TLS-terminating reverse proxy in front — and note that Docker's published ports go around host
firewalls such as ufw, so a published port is reachable whatever the firewall says.

## The contract any replacement must satisfy

This recipe is a convenience, not a requirement: any services satisfying the shapes
[docs/contract.md](../../docs/contract.md) fixes work. STT: `POST /v1/audio/transcriptions`,
multipart, `X-API-Key` when a token is configured, with `model`, `temperature`,
`response_format=json`, `prompt` and `hotwords` fields (a service without `hotwords` ignores
it; quorum degrades gracefully), answering JSON with a `text` string. TTS:
`POST /v1/audio/speech`, JSON `{model, input, voice, response_format: "pcm"}` with `X-API-Key`,
answering raw 24 kHz s16le mono PCM — Kokoro's native output. Voices are Kokoro voice names
(`QUORUM_TTS_VOICE`, default `af_heart`); the cluster's `openai_mappings` patch
([deploy/base/tts.yaml](../base/tts.yaml)) exists for the Vexa bot's voice `auto` and is not
needed for quorum.
