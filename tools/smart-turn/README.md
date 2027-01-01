# smart-turn v3 sidecar (Spike C1)

C1 from [RFC hivecommons/hive#21408](https://github.com/hivecommons/hive/issues/21408) and
[spike C #21411](https://github.com/hivecommons/hive/issues/21411). A small HTTP service that
scores whether a speaker has finished their turn, so quorum can finalize a companion segment at
the early pause instead of always waiting out the 500 ms silence window.

It runs in Python next to the shared transcription service, where `onnxruntime` and HuggingFace's
`WhisperFeatureExtractor` already exist. That avoids two risks at once: a second native dependency
in the single-file quorum bundle, and ONNX Runtime packaging in the companion app. C2 (the
companion port) remains the follow-up.

**Status: opt-in tooling, not wired into quorum — decided, not pending (#204).** On the only
fixture available here (synthetic TTS) the detector fails the RFC's "without more false cut-ins"
bar, so on the evidence gathered the sidecar stays unwired and barge-in stays off by default.
This is a decision, not a hold: the one input that could change it — the RFC Q4 consented
real-audio fixture — is people-only work (two to three consenting speakers on real hardware,
[fixture/README.md](fixture/README.md)), which an agent cannot record. A person who wants the
real-fixture answer runs that session, scores it with `score.py`, and the decision is retaken on
that data. The Parakeet switch is not part of this decision; it is tracked in
[#205](https://github.com/hivecommons/quorum/issues/205). See "Scorecard".

## Wire format

```
POST /turn-complete
Content-Type: application/octet-stream
body: raw mono 16 kHz s16le PCM, the turn audio so far (the last 8 s are scored)

200 {"complete": true, "probability": 0.93, "latency_ms": 42.1, "model": "smart-turn-v3.2-cpu"}
400 empty body, odd byte count, missing Content-Length
401 missing or wrong X-API-Key (when a token is set)
413 body over 32 s
415 Content-Type other than application/octet-stream

GET /healthz -> {"ok": true, "model": "smart-turn-v3.2-cpu"}
```

Both routes require an `X-API-Key` header matching `--token` / `SMART_TURN_TOKEN` when one
is set (compared in constant time, like the transcription service's service token). The
server refuses to start with no token unless `--insecure` /
`SMART_TURN_ALLOW_UNAUTHENTICATED=1` explicitly opts into unauthenticated access, so an
unauthenticated sidecar is always a deliberate choice rather than a default.

The model is `smart-turn-v3.2-cpu.onnx` (BSD-2-Clause, `pipecat-ai/smart-turn-v3`), 8,679,182
bytes. It is fetched by `fetch-model.sh` with a pinned SHA-256 and is not committed.

The Python dependencies get the same integrity check: `requirements.txt` lists every
distribution file of every pinned release (the three top-level pins plus the transitive
closure `--require-hashes` needs) with its PyPI SHA-256, and CI and the Dockerfile install
with `pip install --require-hashes` (#520). A plain `pip install -r requirements.txt` verifies
the hashes too, since pip checks any hash the file carries.

## Run

```
python3.12 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
./fetch-model.sh .
token="$(openssl rand -hex 16)"
python server.py --model ./smart-turn-v3.2-cpu.onnx --port 8081 --token "$token"
```

Without `--token` the server refuses to start unless `--insecure`
(`SMART_TURN_ALLOW_UNAUTHENTICATED=1`) is given; the token can also come from
`SMART_TURN_TOKEN`. The bind defaults to `127.0.0.1`.

The decision cutoff is `--threshold` / `SMART_TURN_THRESHOLD`, default `0.5`: a turn
counts as complete when the model's probability meets it, and the server refuses values
outside 0..=1 at startup (`--threshold must be in 0..=1`). Consult the threshold table
in "Scorecard" before re-running the spike, so the cutoff is a deliberate pick rather
than the silent default. In Docker the same knob is `-e SMART_TURN_THRESHOLD=...`.

Tests (the model shape test needs `SMART_TURN_MODEL`; the `fixture/prepare.sh` tests need
`ffmpeg`, `ffprobe` and `jq`, and are skipped without them outside CI):

```
SMART_TURN_MODEL=./smart-turn-v3.2-cpu.onnx python -m unittest discover -s test -v
```

Score a fixture of `phrase-*.raw` files (mono 16 kHz s16le, one complete utterance each). To
build one from a consented recording, follow [fixture/README.md](fixture/README.md), which covers
the recording session and `fixture/prepare.sh`:

```
SMART_TURN_MODEL=./smart-turn-v3.2-cpu.onnx python score.py /path/to/fixture --json c1.json
```

Docker (the image binds `127.0.0.1`, so `--network host` reaches it on loopback; a
`-p` publish needs `-e SMART_TURN_HOST=0.0.0.0`, which is the deployment's explicit
choice, and a token):

```
docker build -t smart-turn-sidecar .
token="$(openssl rand -hex 16)"
docker run --rm --network host -e SMART_TURN_TOKEN="$token" smart-turn-sidecar
```

CI builds this image and polls the running container's `/healthz` (#253), so a broken
Dockerfile, a dependency bump that fails in the slim base, or a bad model URL or checksum
in `fetch-model.sh` fails the build before it reaches a deploy-time `docker build`.

## Scorecard (synthetic fixture, 2026-12-04)

Fixture: the Spike A synthetic fixture, five TTS phrases from macOS `say` over generated noise
beds (clearly synthetic; the RFC's consented fixture is still needed). Probe: score the turn
audio so far plus 100 ms of silence, the moment quorum would make the early-pause decision.

Probability of "turn complete":

| cut  | p0    | p1    | p2    | p3    | p4    | mean  |
| ---- | ----- | ----- | ----- | ----- | ----- | ----- |
| 40%  | 0.975 | 0.092 | 0.897 | 0.015 | 0.758 | 0.548 |
| 60%  | 0.010 | 0.008 | 0.965 | 0.053 | 0.083 | 0.224 |
| 80%  | 0.017 | 0.055 | 0.214 | 0.041 | 0.982 | 0.262 |
| 100% | 0.938 | 0.044 | 0.957 | 0.829 | 0.982 | 0.750 |

| threshold | false early ends | true ends |
| --------- | ---------------- | --------- |
| 0.5       | 5/15 (33%)       | 4/5 (80%) |
| 0.6       | 5/15 (33%)       | 4/5 (80%) |
| 0.7       | 5/15 (33%)       | 4/5 (80%) |
| 0.8       | 4/15 (27%)       | 4/5 (80%) |
| 0.9       | 3/15 (20%)       | 3/5 (60%) |

- Inference: median 93 ms per call including feature extraction (model-only about 42 ms), single
  thread, CPU.
- Sanity: pure silence scores 0.987 and noise 0.957 on the int8 model. The fp32 export scores
  0.462 on silence. The service is only called after Silero has just seen speech, but this is a
  reason to prefer the fp32 export for any decision that matters.
- `persona_timings` (heard-to-answer) is not measured: that needs a live hive, quorum, and
  transcription stack with the addressed lines labelled, which this environment does not have.

## Verdict

Do not enable this yet. At every sensible threshold a third of mid-sentence pauses are called
complete, which means cutting speakers off, and the true-end rate is 80 percent on five phrases.
That is a small, synthetic sample and real conversational speech may behave differently, but the
RFC's adoption condition is "clearly lowers time to answer without more false cut-ins". This does
not clear it.

Next, in order:

1. Score this sidecar on the RFC Q4 fixture (consented community recordings plus a consented
   laptop-speaker and overlap session, identities scrubbed) and a live `persona_timings` run. The
   harness is built for that; only the data is missing. [fixture/README.md](fixture/README.md) is
   the recording guide and turns the recording into the fixture.
2. If it clears the bar, add quorum's additive `POST /companion/turn` contract route (channel,
   seq, complete) and wire it at `QUORUM_COMPANION_EARLY_MS`, behind a flag.
3. Barge-in as a separate `quorum.contract/v1.x` PR: settle the pending `say` with `cancelled`
   and add `outbox.cancel_speech` for the companion to stop playback.
4. C2, the companion port with `mel_spec` (MIT) and `ort` pinned `=2.0.0-rc.12`, only if C1 shows
   value.

## Gotcha worth recording

Upstream `inference.py` left-pads to 8 s (`audio_utils.truncate_audio_to_last_n_seconds`). Right
padding, which is what `WhisperFeatureExtractor(padding="max_length")` does on its own, puts the
turn end in the middle of the window and makes almost every input look complete. The first probe
here made that mistake and reported 100 percent complete at every cut point.

## Q2 placement cost

What each RFC Q2 model placement would cost to package. All three need the same 8,679,182 byte
model file, fetched with a pinned SHA-256 as `fetch-model.sh` does.

| placement                              | runtime                                                           | native dependency                                             | size cost                                                                                                                            | new service                                 |
| -------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| C1 sidecar (this tool)                 | Python `onnxruntime` (MIT)                                        | none in quorum                                                | none in `quorum.mjs`; its Python deps already exist in transcription                                                                 | yes, one HTTP service next to transcription |
| Companion (`ort`)                      | Rust `ort` `=2.0.0-rc.12`, ONNX Runtime 1.24.4 loaded dynamically | ONNX Runtime library in each companion bundle                 | roughly 20-35 MB per OS, model included ([hivecommons/quorum-companion#94](https://github.com/hivecommons/quorum-companion/pull/94)) | no                                          |
| Quorum in-process (`onnxruntime-node`) | `onnxruntime-node@1.31.1` (MIT)                                   | per-platform `.node` binding plus ONNX Runtime shared library | about 48.1 MB on linux x64, 25.8 MB on linux arm64, next to `quorum.mjs`                                                             | no                                          |

`onnxruntime-node@1.31.1` figures, from `npm view onnxruntime-node@1.31.1 --json` and
`npm pack onnxruntime-node@1.31.1 --dry-run` (latest on 2026-12-07):

- License MIT. Dependencies: `adm-zip` `^0.6.0`, `global-agent` `^4.1.3`, `onnxruntime-common`
  `1.31.1`. A `postinstall` script (`script/install`) runs on install; by default it only fetches
  files not in the tarball, such as the CUDA execution provider.
- Tarball 115,391,311 bytes, `dist.unpackedSize` 307,626,018 bytes, 43 files. Almost all of it is
  native binaries for every platform at once.
- Platforms shipped under `bin/napi-v6/`: linux x64 and arm64, darwin arm64, win32 x64 and arm64.
  There is no darwin x64 build.
- Per platform, quorum's release targets: linux x64 is `libonnxruntime.so.1` (47,552,704 bytes)
  plus `onnxruntime_binding.node` (519,712 bytes); linux arm64 is `libonnxruntime.so.1`
  (25,266,408 bytes) plus `onnxruntime_binding.node` (551,752 bytes). The binaries are glibc
  builds; there is no musl build.
- darwin arm64 is `libonnxruntime.1.31.1.dylib` (45,331,560 bytes, shipped twice, also as
  `libonnxruntime.1.dylib`) plus the binding. win32 x64 and arm64 also ship `DirectML.dll` and
  `dxcompiler.dll` next to `onnxruntime.dll`.
- No `engines` field and no `cpu` field; `os` is `win32`, `darwin`, `linux`. The binaries are
  N-API v6 builds, so they do not depend on the Node ABI and load on quorum's Node 22.12 or later.
- The ONNX Runtime shared library is built from microsoft/onnxruntime, which is MIT. The tarball
  ships no separate license or third-party notice file, so a release that bundles it would need
  to add the ONNX Runtime notice itself.

Image compatibility: quorum ships no container image of its own; the release is `quorum.mjs`
run by the host's Node 22. The glibc-only binaries load on Debian or Ubuntu based hosts and
images, and do not load on Alpine (musl) without a glibc compatibility layer.

How it fits the single-file bundle: it does not. `scripts/bundle.mjs` inlines only pure
JavaScript and keeps native modules in `EXTERNAL`, loaded at runtime through `createRequire` from
the bundle's directory. `onnxruntime-node` loads its binding with a computed path,
``require(`../bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`)``,
which esbuild cannot resolve or embed, and the binding in turn needs the ONNX Runtime shared
library beside it. To use it, quorum would have to:

1. Add `onnxruntime-node` to `EXTERNAL` in `scripts/bundle.mjs` and load it lazily inside
   try/catch, the way `@snazzah/davey` is handled, so a missing install disables turn scoring
   instead of crashing quorum.
2. Document an `npm install --prefix /opt/quorum --no-save onnxruntime-node@1.31.1` step next
   to the bundle, as the README does for Discord. That pulls the full 307.6 MB unpacked package
   unless the unused platforms are pruned afterwards.
3. Smoke-test the bundle with and without it on the amd64 and arm64 runners, and ship the model
   file alongside.

This is the second native dependency the C1 design set out to avoid. The release would stop being
"one file plus one optional native module" for anyone who wants turn scoring.

What these figures do not tell us yet: inference time, CPU load and memory of `onnxruntime-node`
inside quorum's event loop are not measured here. They should be measured on the consented
real-speech fixture, with the same `score.py` cut points, before the placements are compared on
speed.

## Licensing

This code is Apache-2.0 (the repository license). The model is BSD-2-Clause
(`pipecat-ai/smart-turn-v3`, Whisper Tiny backbone, about 8M parameters). Dependencies are
`numpy` (BSD-3), `onnxruntime` (MIT), and `transformers` (Apache-2.0). No model weights are
committed.
