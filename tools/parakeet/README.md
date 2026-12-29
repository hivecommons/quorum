# Parakeet transcription spike (Spike B)

Spike B from [RFC hivecommons/hive#21408](https://github.com/hivecommons/hive/issues/21408),
tracked by [hivecommons/hive#21410](https://github.com/hivecommons/hive/issues/21410): is
Parakeet TDT 0.6B v3 a better speech-to-text model for Betty than the realtime tier's Whisper
`base.en`, and what would it cost on a server and on a laptop?

**Dormant by decision on 2026-12-28, see [#205](https://github.com/hivecommons/quorum/issues/205).**
Against the deployed `base.en` tier with the production prompt, the Parakeet export measured below
did not win: 8.0% word error rate against 7.7%, and worse in noise. The realtime tier stays on
`base.en`. A re-run the same day with upstream's newer export was closer: Parakeet 6.7% against
7.6% overall, 6.7% against 9.8% through laptop speakers, and level in noise at 7.7%. The agreed
rule needed a win in noise too, so the decision did not change.
The bench still runs, for anyone who wants to re-check: see
[Bench from inside the cluster](#bench-from-inside-the-cluster).

**Status: opt-in tooling. Nothing in quorum calls it.** Following
the RFC's direction (Betty is cloud-first; the server variant is the one that matters for her),
this spike measures Parakeet against `base.en` on the same runtime and ships an
OpenAI-compatible Parakeet server that quorum can use without any change, by pointing
`QUORUM_TRANSCRIBE_URL` at it. The on-device companion variant was not built; the quorum route it would use
shipped separately (see [On-device transcription route](#on-device-transcription-route-rfc-q3)).

## What is here

| file              | what it does                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch-models.sh` | downloads the pinned models, SHA-256 checked (see [Model pins](#model-pins))                                                                                                                                                                                                                                                  |
| `make-fixture.js` | builds the synthetic fixture: 20 meeting lines (11 addressed to Betty) spoken by Kokoro v0.19 in four voices, in four conditions, 80 clips                                                                                                                                                                                    |
| `score.js`        | WER, hotword recall, decode latency, real-time factor, CPU time, load time and peak memory per engine, each engine in its own process                                                                                                                                                                                         |
| `server.js`       | an OpenAI-compatible `POST /v1/audio/transcriptions` serving Parakeet (or `base.en`), the same wire shape as the shared transcription service: X-API-Key auth when `API_TOKEN` is set (constant-time check), 503 + `Retry-After` while busy. Binds `127.0.0.1` by default and refuses an unauthenticated bind beyond loopback |
| `bench-http.js`   | sends the fixture through quorum's own `Transcriber` (from `npm run build`) to a server, times each round trip and reports the scorecard's accuracy columns                                                                                                                                                                   |

Both engines run through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (`sherpa-onnx-node`,
Apache-2.0, ONNX Runtime inside). That is the same runtime family Meetily uses for Parakeet
(`ort`), and it lets both models be compared on one runtime and one machine.

## Run

```
npm ci
./fetch-models.sh ./models            # about 1.3 GB download
node make-fixture.js                  # about 90 s on two cores
node score.js --threads 2 --json results/score.json
node --test test/*.test.js            # unit tests, no models needed
```

The server, and the end-to-end check through quorum's client (build quorum first with
`npm run build` at the repository root):

```
node server.js --port 8000 --threads 2            # Parakeet
node bench-http.js --url http://127.0.0.1:8000 --condition clean
```

The server binds `127.0.0.1` by default. To expose it to the network, pass `--host 0.0.0.0`
and set `API_TOKEN`: the server refuses to start otherwise, since the endpoint transcribes
whatever audio it is sent, and clients must then send a matching `X-API-Key` (checked in
constant time, like the main service's bearer check).

`sherpa-onnx-node` is pinned to 1.12.40: 2.x dropped the bundled espeak-ng phonemizer, so Kokoro
can no longer speak words outside its lexicon (`rationguard`, `promptargs`), which the fixture
needs. The native `sherpa-onnx-<platform>` packages are held at the same version by `overrides` in
`package.json` (the Node package alone accepts any later 1.x), and Dependabot ignores both. The
`parakeet-tools` workflow builds the fixture and scores both engines on every pull request that
touches this directory.

### Model pins

`fetch-models.sh` checks the SHA-256 of every download. Upstream
[replaces its release archives in place](https://github.com/k2-fsa/sherpa-onnx/pull/4510) and says
it will keep doing so, so Parakeet and Whisper are downloaded from a fixed commit of the
publisher's Hugging Face repository instead. Kokoro still comes from a release archive.

The Parakeet pin (2026-12-28) is not the export the scorecard below measured. Upstream re-exported
it on 2026-12-14 to keep 29 encoder convolutions in float32, because the old int8 encoder dropped
speech ([k2-fsa/sherpa-onnx#4509](https://github.com/k2-fsa/sherpa-onnx/issues/4509)). The decoder,
joiner and tokens did not change.

To move a pin, read what upstream changed first, then update the commit and the checksums together.

## Scorecard (2026-12-08)

Machine: Linux x64, Intel Xeon, a 2-CPU cgroup quota, 6 GB RAM, no GPU. Engines: Parakeet TDT
0.6B v3 int8 (`sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`) and Whisper `base.en` fp32
(`sherpa-onnx-whisper-base.en`), greedy decoding, no prompt. Fixture: `make-fixture.js` above.

### Accuracy

| condition              | Parakeet WER | `base.en` WER | Parakeet hotword recall | `base.en` hotword recall | "Betty" on addressed lines (both) |
| ---------------------- | ------------ | ------------- | ----------------------- | ------------------------ | --------------------------------- |
| clean                  | 7.2%         | 5.7%          | 29/36 (80.6%)           | 28/36 (77.8%)            | 11/11                             |
| noisy (5 dB SNR)       | 11.3%        | 15.5%         | 22/36 (61.1%)           | 21/36 (58.3%)            | 11/11                             |
| soft speaker           | 6.7%         | 7.7%          | 29/36 (80.6%)           | 27/36 (75.0%)            | 11/11                             |
| laptop speakers + room | 6.7%         | 10.8%         | 27/36 (75.0%)           | 24/36 (66.7%)            | 11/11                             |
| **all 80 clips**       | **8.0%**     | **9.9%**      | **107/144 (74.3%)**     | **100/144 (69.4%)**      | 44/44                             |

The hotwords that differ:

| hotword       | Parakeet      | `base.en`                   |
| ------------- | ------------- | --------------------------- |
| hive queue    | 7/12          | 1/12 ("Hive Q", "hive cue") |
| betty leave   | 6/8           | 5/8                         |
| KubeCon       | 3/4           | 0/4 ("cube con")            |
| vexa          | 0/4 ("Vexer") | 2/4                         |
| pull requests | 3/4           | 4/4                         |

Both miss `rationguard` ("Ration Guard"), `Spektacular` ("spectacular"), `promptargs`, `pluk`
and `hotshot` (Kokoro itself mispronounces the last as "heartchart") in every condition.
"Betty" is heard on every addressed line by both.

### Speed and cost (2 threads)

|                                                   | Parakeet                | `base.en`        |
| ------------------------------------------------- | ----------------------- | ---------------- |
| model load (first load, cold cache)               | 8.8-11.1 s              | 4.0-4.2 s        |
| resident memory after load                        | 790 MB                  | 366 MB           |
| peak resident memory (scoring, and serving)       | 961-1,023 MB            | 670-762 MB       |
| decode per utterance, p50 / p95                   | 809 / 1,078 ms          | 1,305 / 1,973 ms |
| real-time factor, p50                             | 0.22                    | 0.37             |
| CPU seconds per second of audio                   | 0.43                    | 0.70             |
| quorum `Transcriber` round trip, clean, p50 / p95 | 815 / 1,195 ms          | 1,249 / 1,693 ms |
| quorum `Transcriber` round trip, noisy, p50 / p95 | 884 / 1,631 ms          | 1,255 / 1,507 ms |
| model on disk                                     | 670 MB (encoder 652 MB) | 292 MB (fp32)    |
| download                                          | 487 MB                  | 209 MB           |

With 4 threads both got slower (Parakeet p50 1,513 ms, `base.en` 1,911 ms), because the cgroup
allows two CPUs; size the thread count to the Pod's CPU limit.

End of speech to final segment, for a companion or Discord utterance, is quorum's silence window
(`QUORUM_COMPANION_SILENCE_MS`, 500 ms) plus the round trip above, or only the round trip when
early transcription answers in time. On this machine Parakeet takes about 430 ms off every final
segment against the same-runtime `base.en`, and the server change needs no quorum change.

### What this does not measure

- **Production `base.en` is not this `base.en`.** The realtime tier runs faster-whisper
  (CTranslate2, int8), with quorum's `prompt` and `hotwords`. Here `base.en` is the fp32 ONNX
  export with greedy decoding and no prompt, because PyPI was unreachable from this machine. The
  production service is likely faster, and its prompt is what spells "Betty" and the hotwords, so
  its hotword recall is likely better than measured here. The comparison is fair model against
  model; it is not yet Parakeet against the deployed tier. Run `bench-http.js` against the real
  service to close that.
- **Parakeet takes no prompt.** quorum's `prompt` and `hotwords` are ignored. sherpa-onnx can bias
  a transducer towards hotwords (`modified_beam_search` with a hotwords file), but needs the
  model's `bpe.vocab`, which this export does not ship; generating it from the NeMo tokenizer is
  the follow-up if Parakeet is adopted, and would address `rationguard`, `promptargs` and
  `Spektacular`.
- **The fixture is synthetic** (TTS speech, generated noise). The RFC Q4 consented fixture is
  still needed for word error rate that means something about real meetings, and for
  `speech_start_ms` on addressed lines, which needs a live hive.
- **Laptop cost:** measured only as Linux x64 server CPU above. Apple silicon, Windows, battery
  over 30 minutes and the companion's own first-load time were not measured (no such machines
  here). From the CPU figure, 30 minutes of continuous speech on one channel would cost about
  13 CPU-minutes on this Xeon, with about 1 GB resident and a 487 MB first download.

## Verdict

Parakeet is the better model on this fixture: lower word error rate overall (8.0% against 9.9%),
clearly better in noise and through laptop speakers, much better on "hive queue", and cheaper per
second of audio than `base.en` on the same runtime, at about 2.5 times the memory. It is not
better on clean speech (7.2% against 5.7%) and it cannot be prompted.

For Betty the server variant is the useful one, as the RFC said: `server.js` is a drop-in for the
realtime tier that quorum's client already speaks to.

**Adoption was declined on 2026-12-28** on
[quorum#205](https://github.com/hivecommons/quorum/issues/205), after step 1 below ran: this spike
had not measured the production service, and Parakeet did not beat it. Steps 2 and 3 do not go
ahead. The path was, in order:

1. Run `bench-http.js` against the deployed faster-whisper `base.en` with the production prompt
   ([below](#bench-against-the-deployed-tier-adoption-step-1)), on the synthetic fixture, and post
   the output on #205. This does not wait for the RFC Q4 consented fixture.
2. If Parakeet still wins, put it in the shared transcription service (hivecommons/vexa) as a
   model choice for the realtime tier, rather than deploying this Node server.
3. Add hotword biasing (`bpe.vocab`) if the misses on project names matter in real meetings.

On-device transcription in the companion is not worth building for Betty on this evidence: the
server change gives the accuracy gain to every platform without a 487 MB download and about 1 GB
of memory on the host's laptop.

## Bench against the deployed tier (adoption step 1)

The [`parakeet-bench`](../../.github/workflows/parakeet-bench.yml) workflow does this step: the
owner adds the `TRANSCRIPTION_SERVICE_URL` and `TRANSCRIPTION_SERVICE_TOKEN` repository secrets
once, then runs it from the Actions tab (default branch only). It runs `bench-http.js` and
`score.js` and posts the scorecard to the job summary and on
[quorum#205](https://github.com/hivecommons/quorum/issues/205). The rest of this section is the
same bench by hand.

Step 1 above needs no new data, only the service token: the same fixture through the same client
against the deployed realtime tier — the faster-whisper `base.en` (float16, GPU) behind
`https://stt-gw.hivecommons.dev` ([deploy/lke](../../deploy/lke/README.md)). The client is
quorum's own `Transcriber`, so the request carries the production `prompt` and `hotwords`
exactly as in a meeting; only the server differs.

```
npm run build                # at the repository root: quorum's own Transcriber
cd tools/parakeet
npm ci && ./fetch-models.sh ./models && node make-fixture.js   # once; ~1.3 GB, ~90 s
node bench-http.js --url https://stt-gw.hivecommons.dev --condition all
```

`--token` (default: `$TRANSCRIPTION_SERVICE_TOKEN`, the `vexa-admin` secret's value the
consuming hives hold in their keystore) supplies the `X-API-Key` the endpoint checks.
`--condition all` prints one row per condition plus an `all` row — WER, hotword recall, "Betty"
on addressed lines, and the round trip — the same columns the scorecard above reports, so the
rows paste next to the Parakeet and `base.en` tables. Post the output on
[quorum#205](https://github.com/hivecommons/quorum/issues/205), where the decision is made.
WER and the recall columns are comparable across machines; the round-trip columns are not (the
scorecard's machine is described above).
If the deployed tier still loses on the accuracy columns, the next steps are the verdict's 2 and
3: Parakeet as a model choice in the shared transcription service (hivecommons/vexa), then
hotword biasing. If it does not, the realtime tier stays on `base.en`.

### Bench from inside the cluster

This is the way to run the bench without copying the service token anywhere. `bench-job.yaml` is a
Kubernetes Job that runs in the namespace holding the token's Secret and reads it by reference. It
also scores Parakeet and the local `base.en` on the same fixture. It takes a few minutes and
sends the service 80 short clips, one at a time, so avoid running it during a meeting.

Fill in these five values. The first four describe your own deployment:

| variable      | what it is                                                                |
| ------------- | ------------------------------------------------------------------------- |
| `NAMESPACE`   | the namespace with the transcription service and the token's Secret       |
| `SERVICE_URL` | the service's in-cluster base URL, such as `http://<service>:<port>`      |
| `SECRET_NAME` | the Secret that holds the service token                                   |
| `SECRET_KEY`  | the key in that Secret (`kubectl describe secret` lists keys, not values) |
| `COMMIT`      | the quorum commit to run; it must be pushed to GitHub                     |

```
NAMESPACE=... SERVICE_URL=... SECRET_NAME=... SECRET_KEY=... COMMIT=$(git rev-parse HEAD)

# Start it
sed -e "s|__SERVICE_URL__|$SERVICE_URL|" -e "s|__SECRET_NAME__|$SECRET_NAME|" \
    -e "s|__SECRET_KEY__|$SECRET_KEY|" -e "s|__COMMIT__|$COMMIT|" bench-job.yaml |
  kubectl apply -n "$NAMESPACE" -f -

# Wait, then read the scorecard
kubectl wait -n "$NAMESPACE" --for=condition=complete --timeout=30m job/parakeet-bench
kubectl logs -n "$NAMESPACE" job/parakeet-bench -c bench

# If it failed, the preparation log usually says why
kubectl logs -n "$NAMESPACE" job/parakeet-bench -c prepare

# Delete it (it also expires an hour after finishing)
kubectl delete -n "$NAMESPACE" job/parakeet-bench
```

## On-device transcription route (RFC Q3)

The route a companion that transcribes on the person's own computer would use is part of quorum,
as an addition to `quorum.contract/v1` behind `QUORUM_COMPANION_TEXT_SEGMENTS` (default off):
`POST /companion/segments`, one JSON utterance `{start_ms, end_ms, speech_end_ms?, text}` per `seq`
per channel. [docs/contract.md](../../docs/contract.md) is the normative description (body,
limits, status codes, and how it interacts with `QUORUM_TRANSCRIBE_URL` and barge-in); this spike
did not change it.

## Licensing

This code is Apache-2.0. No model weights and no Meetily source are committed or copied, so no
`NOTICE` entry is needed here; the models are downloaded by `fetch-models.sh`:

- Parakeet TDT 0.6B v3 by NVIDIA, CC-BY-4.0
  ([nvidia/parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)); the ONNX
  int8 export is from the sherpa-onnx project. Anything that ships or serves it must carry this
  attribution.
- Whisper `base.en` by OpenAI, MIT.
- Kokoro v0.19 (hexgrad), Apache-2.0, only to build the fixture.
- `sherpa-onnx-node` (Apache-2.0) bundles ONNX Runtime (MIT).
