# Shared Vexa service on hive-oke

Quorum (RFC #1) uses one shared Vexa control plane per cluster. On hive-oke it runs in namespace
`meetings`, and nothing outside that namespace is touched. The only cluster-scoped object is the
`meetings` Namespace.

This directory is the hive-oke overlay over the shared stack in `../base` (see
[../base/README.md](../base/README.md)): the manifests, the helm values, the installer and the
smoke test live there once, and this directory carries only what hive-oke differs in. Render it
with `kubectl kustomize deploy/hive-oke`.

| File                        | What it is                                                                       |
| --------------------------- | -------------------------------------------------------------------------------- |
| `kustomization.yaml`        | The overlay: `../base` plus the patches and extra resources below                |
| `values.yaml`               | Helm values layered over `../base/values.yaml` (arm64 bots, `oci-bv` storage)    |
| `transcription-rt-cpu.yaml` | CPU Whisper realtime fallback Deployment (`base.en`, int8; see "What runs")      |
| `tts-cpu.yaml`              | CPU Kokoro TTS fallback Deployment                                               |
| `patches/`                  | The hive-oke patches (see below)                                                 |
| `install.sh`                | Wrapper that execs `../base/install.sh` with this directory                      |
| `mail/`                     | hive-mx, hive's receive-only mail receiver, in namespace `mail` (mail/README.md) |

The patches in `patches/` carry everything hive-oke differs in from the shared base: the two
live Service selectors stay on the CPU tiers until the GPU cutover (`transcription-service-cpu.yaml`,
`tts-service-cpu.yaml`), the GPU realtime tier runs 2 replicas on the A10
(`transcription-rt-gpu-replicas.yaml`), the batch tier pins to the x86 node
(`transcription-batch-amd64.yaml`), the GPU TTS tier gets the A10 memory sizing
(`tts-gpu-resources.yaml`), and versitygw uses `oci-bv` (`versitygw-storage.yaml`).

## Versions (all pinned by tag and digest)

Everything Vexa comes from one commit of hivecommons/vexa `main`: a985e08c91e587ba83b491d2cbb164288bd42414 (chart 0.13.4).
It is upstream Vexa `main` plus our patches (hivecommons/vexa#2 Teams chat-write, #3 speak route, #7 Teams
per-track capture, #8 Google Meet end of turn, #9 cached and prewarmed short TTS lines, #20 and #38
the listening tone and its configurable trigger).

The bot plays its listening chime, instead of speaking, only for the line in
`runtime.listeningToneTrigger` (`BOT_LISTENING_TONE_TRIGGER`). It must equal `LISTENING_TONE_TEXT`
in `src/vexa/adapter.ts` of the Quorum release hive runs (`[[hive:listening-tone]]` today), or the
bot reads that line aloud. `test/deploy-pins.test.ts` keeps the two equal in this repo; hive picks
up a new Quorum only through its `QUORUM_VERSION` pin, so change the token in both places only
together with that bump.
Upstream v0.12.28 has no meeting chat-post route and its `/ws` sends no chat events; both
are on upstream `main`, and upstream publishes control-plane images only for releases.

| Component                                | Image                                                                            |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| Chart                                    | `deploy/helm/charts/vexa` at hivecommons/vexa a985e08 (chart 0.13.4)             |
| gateway                                  | `ghcr.io/hivecommons/vexa-gateway:main-a985e08-quorum`                           |
| admin-api                                | `ghcr.io/hivecommons/vexa-admin-api:main-a985e08-quorum`                         |
| meeting-api                              | `ghcr.io/hivecommons/vexa-meeting-api:main-a985e08-quorum`                       |
| runtime                                  | `ghcr.io/hivecommons/vexa-runtime:main-a985e08-quorum`                           |
| meeting bot                              | `ghcr.io/hivecommons/vexa-bot:main-a985e08-quorum`                               |
| CPU transcription (hotwords, warm-up)    | `ghcr.io/hivecommons/vexa-transcription-cpu:main-a985e08-quorum`                 |
| GPU transcription (CUDA, base.en baked)  | `ghcr.io/hivecommons/vexa-transcription-gpu:main-a985e08-quorum`                 |
| agent-api, agent-worker (pinned, unused) | `ghcr.io/hivecommons/vexa-agent-api`, `vexa-agent-worker` `:main-a985e08-quorum` |
| mcp (pinned, disabled)                   | `ghcr.io/hivecommons/vexa-mcp:main-a985e08-quorum`                               |
| postgres                                 | `docker.io/library/postgres:17.12-alpine`                                        |
| redis                                    | `docker.io/valkey/valkey:8.1.13-alpine`                                          |
| S3                                       | `docker.io/versity/versitygw:v1.12.0`                                            |
| TTS (not Vexa; upstream image)           | `ghcr.io/remsky/kokoro-fastapi-cpu:v0.12.0`                                      |
| web search (not Vexa; upstream image)    | `docker.io/searxng/searxng:2027.1.1-d2cb973ba`                                   |

Digests are in `../base/values.yaml`, `../base/transcription.yaml`, `../base/tts.yaml`,
`../base/searxng.yaml`, `../base/versitygw.yaml` and `transcription-rt-cpu.yaml`. Each Vexa
image is a manifest list with linux/amd64 and linux/arm64, built on native runners by
`.github/workflows/quorum-images.yml` in hivecommons/vexa (`source=main`). Every hive-oke node is arm64.
Images must be fully qualified
(`docker.io/...`, `ghcr.io/...`) because hive-oke runs CRI-O with short-name mode set to
enforcing.

## What runs

- Control plane: gateway x2, admin-api x2, meeting-api x2, runtime x1 (k8s backend, namespaced
  Role only), postgres, redis. agent-api, mcp, terminal, and dashboard are disabled: Quorum needs
  none of them, so no model credentials live here.
- The chart's bot seccomp installer (`runtime.botSandbox`, a hostPath DaemonSet on every node) is
  off: it writes node files outside `meetings` and its Pods would take the bot slots in the pod
  quota. Bots run under RuntimeDefault seccomp, as they did on v0.12.
- All Services are ClusterIP. There is no Ingress, LoadBalancer, or NodePort (the ResourceQuota
  also caps `services.loadbalancers` and `services.nodeports` at 0).
- Bots: one bare Pod per meeting, created by the runtime. Each is Guaranteed at 1 CPU / 2560Mi
  (`runtime.workloadResources.meetingBot`) and pinned to `kubernetes.io/arch: arm64`.
- Transcription, three tiers (all need `TRANSCRIPTION_SERVICE_TOKEN`). The bots and Quorum's
  Discord and companion paths call Service `vexa-transcription:8000`, which selects the CPU
  realtime tier as committed. `prompt` and `hotwords` work on both realtime tiers.
  - realtime CPU, selected by the Service today: Deployment `vexa-transcription-rt` (2 replicas on
    the x86 node, model `base.en`, beam 1, 4 threads, 2-4 CPU / 1-2Gi each).
    In-cluster benchmark on 2-6 s spoken questions (beam 1, 4 threads,
    P50 / P95 per clip): tiny.en 0.5 / 0.6 s (misheard words), base.en 0.8-0.9 / 1.0 s,
    distil-small.en 1.9 / 2.0 s, small.en 2.1-2.3 / 2.5-2.8 s; 2 threads is about 1.6x slower.
    base.en is fetched at a pinned Hugging Face commit by an init container; the server runs
    offline and runs one warm-up inference before it reports ready.
  - realtime GPU (cutover pending the betty-gpu node): Deployment `vexa-transcription-rt-gpu`,
    2 replicas time-slicing the betty-gpu node's A10, CUDA image with `base.en` baked in, float16,
    2-4 CPU / 4-8Gi + 1 GPU each. A 2-6 s clip costs tens of milliseconds on the A10 - the same
    clip that costs 0.8-0.9 s P50 on the ARM CPU benchmark above - and the service's
    GPU-benchmarked MAX_ACTIVE_REQUESTS=20 absorbs concurrent meetings without the CPU tier's 503
    load-shedding. To cut over, delete the Service selector patch
    `patches/transcription-service-cpu.yaml` (the base selector already points at the GPU tier);
    re-add it to fall back.
  - batch: `vexa-transcription-batch:8000` (Deployment `vexa-transcription`, 1 replica, model
    `small`, beam 5, 2-4 CPU / 2-4Gi) for after-meeting transcription.
  - Probes time out at 5 s: a busy worker answers `/health` late, and the 1 s default once got
    the worker killed mid-meeting, which callers saw as 503s.
- Text-to-speech: `vexa-tts:8880`, which selects the CPU Deployment `vexa-tts` as committed
  (1-2 CPU / 1.5-3Gi, about 1.05Gi resident idle). The GPU Deployment `vexa-tts-gpu` (1-2 CPU /
  4-8Gi + 1 GPU) takes over at cutover (delete `patches/tts-service-cpu.yaml`). It needs
  `TTS_API_TOKEN`. See Voice.
- The GPU node (betty-gpu pool, one `VM.GPU.A10.1`, us-ashburn AD-2) is tainted
  `meetings-gpu=true:NoSchedule` and labelled `hivecommons.org/meetings-gpu=true`; only the two
  GPU deployments tolerate it. The OKE Cluster Autoscaler add-on keeps the pool between 0 and 1
  nodes, so the node exists - and costs - only while the GPU pods are up: scale
  `vexa-transcription-rt-gpu` and `vexa-tts-gpu` to 0 between meetings and the node goes away.
- Web search: `searxng:8080`, 50m-500m CPU / 128-384Mi. Not part of Quorum; it is here for
  hive's Betty. See SearXNG.

## Meeting API used by Quorum

- `POST /bots/{platform}/{native_meeting_id}/chat` posts into the meeting chat (Teams: the
  bot types into the meeting chat, hivecommons/vexa#2). It answers a 4xx while the bot is not yet
  in the meeting.
- `/ws` (header `X-API-Key`) sends `meeting.status` frames for the tenant's meetings, and chat
  and transcript frames for meetings it subscribes to (`{"action": "subscribe", "meetings":
[{"platform": ..., "native_id": ...}]}`).
- `POST` / `DELETE /bots/{platform}/{native_meeting_id}/speak`: see Voice.

## Voice

Voice is **available per bot, off by default**.

**TTS service.** [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (model weights
Apache-2.0) served by [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) (Apache-2.0)
v0.12.0, in two tiers that share ConfigMap `vexa-tts-mappings`:

- **CPU** (`tts-cpu.yaml`, Deployment `vexa-tts`, Service `vexa-tts:8880` points here as committed):
  the upstream CPU image
  `ghcr.io/remsky/kokoro-fastapi-cpu:v0.12.0@sha256:59a3840738b8696b2e37937db17f9639bc191e2349df635e5277887b93cc9c78`
  (manifest list, linux/amd64 + linux/arm64, model and voices baked in, `DOWNLOAD_MODEL=false`).
- **GPU** (Deployment `vexa-tts-gpu`, cutover pending the betty-gpu node): the upstream GPU image
  `ghcr.io/remsky/kokoro-fastapi-gpu:v0.12.0@sha256:3f9977dc63c0baf7f7035278a9fbee02c1cfab9f8bf4a8a907b4ae494d956500`
  (linux/amd64 + linux/arm64, model baked in) on the betty-gpu node pool. A sentence synthesizes in well under
  half a second instead of 1-3 s of CPU. To cut over, point the `vexa-tts` Service selector at
  `vexa-tts-gpu`; flip it back to fall back.

Both run only in `meetings` (ClusterIP) and call no external or paid API. Chosen on 2026-11-15:
Kokoro-FastAPI had 140 commits in the previous 90 days (v0.10.0 released 2026-11-08) and serves
the OpenAI-compatible endpoint the bot calls. Piper was the alternative, but rhasspy/piper (MIT)
is archived and its maintained successor, OHF-Voice/piper1-gpl, is GPL-3.0. Only the HTTP API is
on: web player, websocket TTS, inline `[voice:...]` tags and SSML are disabled (`ENABLE_*` in
`../base/tts.yaml` and `tts-cpu.yaml`).

**What the bot sends.** A bot sent with voice gets `TTS_SERVICE_URL=http://vexa-tts:8880` and
`TTS_API_TOKEN` from meeting-api (as plain env on its Pod; bots without voice get neither) and, for each spoken line, POSTs
`/v1/audio/speech {"model": "tts-1", "input": <text>, "voice": <voice or "auto">,
"response_format": "pcm"}` with header `X-API-Key: $TTS_API_TOKEN`. It streams the reply (raw
24 kHz s16le mono, Kokoro's native rate) into `paplay` on its PulseAudio `tts_sink`, which
Chromium captures as its microphone; the sink is unmuted only while a line plays. Kokoro-FastAPI
checks the key against `API_KEYS` (a request without it gets 401). It rejects the voice `auto`,
so ConfigMap `vexa-tts-mappings` replaces the image's `openai_mappings.json` with the same file
plus `"auto": "af_heart"`; re-copy it from the new tag when the image is bumped. OpenAI voice
names (`alloy`, `nova`, ...) and Kokoro voice ids (`af_heart`, `bm_george`, ...) also work.

**How voice is gated.**

1. Hive policy decides whether hive may speak in a meeting (voice rules, consent, budgets; see
   `docs/contract.md`). Only then does it call quorum `say`.
2. quorum `meeting.join {voice: true}` (default `QUORUM_VEXA_VOICE=false`) is the only way a bot
   is started able to speak: quorum then sends `voice_agent_enabled: true` on `POST /bots`.
   Without it quorum's `say` answers `platform_unavailable`.
3. meeting-api: `VOICE_AGENT_ENABLED` stays `"false"`. It is the default for a `POST /bots` that
   does not say, and quorum omits the field when voice is off, so `true` would make every bot a
   speaking bot. `POST /bots` with `voice_agent_enabled: true` works because `TTS_SERVICE_URL`
   is set (without it, 422).
4. `POST .../speak` answers 409 until the bot is admitted, 409 for a bot sent without voice,
   and is limited per meeting (`SPEAK_POSTS_PER_WINDOW` per `SPEAK_WINDOW_SEC`).

`smoke.sh` checks the TTS directly (24 kHz PCM back for a short sentence, 401 without the key),
then sends a voice bot (201) and expects `/speak` to answer 409 "not in the meeting".

## SearXNG (web search for Betty)

Hive's Betty (hivecommons/hive#18393) searches the web through a self-hosted
[SearXNG](https://github.com/searxng/searxng) (AGPL-3.0, run unmodified) instead of a paid search
API:

```
GET http://searxng.meetings.svc.cluster.local:8080/search?format=json&q=<query>
```

- Image: the upstream
  `docker.io/searxng/searxng:2027.1.1-d2cb973ba@sha256:2ed146987413cda5e82eda3406d5d4e037a5adb2b7b8ab6d43a116761412c3b1`
  (manifest list, linux/amd64 + linux/arm64 + linux/arm/v7). To bump, pick a newer date tag on
  Docker Hub, pin tag plus index digest (`crane digest`), and check the image's
  `entrypoint.sh` still serves with granian on `GRANIAN_HOST`/`GRANIAN_PORT` and that
  `/healthz` still exists in `searx/webapp.py`.
- `searxng.yaml`: ConfigMap `searxng-settings` (`settings.yml`), Deployment `searxng` (1
  replica, Recreate, runs as the image's `searxng` user 977, read-only root filesystem with
  emptyDir `/var/cache/searxng` and `/tmp`, all capabilities dropped, probes on `/healthz`),
  Service `searxng` (ClusterIP, 8080).
- Settings: upstream defaults with `engines.keep_only` wikipedia, wikidata, mwmbl, github,
  stackoverflow, mdn, hackernews (duckduckgo and brave are left out on purpose: both block the egress address). `search.formats` adds `json`. `limiter`,
  `public_instance` and `image_proxy` are off: the Service is ClusterIP only, so no valkey is
  needed. `general.contact_url` is set because the wikipedia engine refuses to load without
  it. A plain query uses category `general` (wikipedia, wikidata, mwmbl); github,
  stackoverflow, mdn and hackernews answer `&categories=it`.
- Secret `searxng-secret` (key `SEARXNG_SECRET`, the `server.secret_key`) is created by
  `install.sh` with a random value if it does not exist.
- Startup logs two harmless lines: `/etc/searxng` and `/var/cache/searxng` "not owned by
  searxng:searxng" (they are `root:searxng`; the ConfigMap is read-only and the cache is group
  writable), and "X-Forwarded-For nor X-Real-IP header is set!" once (the limiter is off).
- Pods: it is one of the `controlPlanePods` in the ResourceQuota (16 to 17 Pods when it was
  added; bot slots stay 4).

Smoke test (2026-11-16, from a throwaway Pod in `meetings`): `q=kubernetes`,
`q=golang generics`, `q=rust borrow checker` each returned 26 results with title, url and
content in 0.6-0.9 s; `categories=it` returned 40 (github 30, stackoverflow 10) in 1.1 s.
From the hive-oke egress address duckduckgo answered CAPTCHA (listed in
`unresponsive_engines`), so general results came from brave; wikipedia adds infobox
results rather than list results.

```bash
kubectl --context hive-oke -n meetings run searxng-smoke --rm -i --restart=Never \
  --image=docker.io/curlimages/curl:8.23.0@sha256:3fb7e13e5d179a845c97d78204f3f1064d1907037f26a3ebf91710571151fd93 \
  -- curl -s -m 20 'http://searxng.meetings.svc.cluster.local:8080/search?format=json&q=kubernetes'
```

The smoke Pod takes a bot slot while it runs.

## Privacy defaults

- `RECORDING_ENABLED=false`: no audio or video recording unless a request explicitly asks for it.
- The captured-signal tape (raw capture uploads for replay) is off twice: the chart default
  (`diagnostics.captureSignal: "false"`, `VEXA_CAPTURE_SIGNAL_DEFAULT`), and fleet-wide through
  admin-api `PUT /internal/settings/diagnostics {"capture_signal": "false"}`, which `install.sh`
  applies on every run. `smoke.sh` checks the setting reads `"false"` and the bucket is empty.
- Bot display name: "Hive notes (AI notetaker)".

## Limits

- `quorum.maxConcurrentBots: 4` in `../base/values.yaml` is the single source. It is enforced in two places:
  - ResourceQuota `meetings-quota` sets `pods` = `controlPlanePods` (18 in `../base/values.yaml`, including vexa-tts, searxng
    and the five transcription Pods) + 4.
    A quota cannot select only bot Pods, so while a rollout surges or an ops Pod runs, that Pod uses a bot slot, and
    a rollout waits for a free slot.
  - The tenant user's `max_concurrent_bots` in admin-api, set to the same value.
- LimitRange `meetings-defaults` sets defaults for containers without resources: 1-1.5 CPU,
  1100Mi-2560Mi, per upstream bot guidance. The per-container max is 4 CPU / 6Gi.

## Network

NetworkPolicy `vexa-gateway-ingress` (`../base/policy.yaml`) allows gateway ingress (TCP 8000) only from
namespaces with the label key `hive.kubestellar.io/hive-id`, and from `meetings`. The chart's own
NetworkPolicies (`networkPolicy.enabled`) are off: one has the same name, and its namespace-wide
default-deny would also block versitygw and the transcription service, which the chart does not
render.

**hive-oke runs flannel, which does not enforce NetworkPolicy.** The policy records intent and
starts working only if the CNI changes. The real boundary is the per-tenant Vexa API key: the
bot, meeting, and transcript routes require `X-API-Key` (scopes `bot` / `tx`), and each tenant
sees only its own meetings.

## Secrets (names only; values are random, created by install.sh, never in git)

| Secret                         | Keys                                                                                                                                                                                                                                                        | Used by                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `vexa-admin`                   | `ADMIN_API_TOKEN`, `INTERNAL_API_SECRET`, `TRANSCRIPTION_SERVICE_TOKEN`, `VEXA_DISPATCH_SIGNING_KEY`, `NEXTAUTH_SECRET`, `VEXA_SERVICE_AUTHORITY_SECRET`, `VEXA_SYSTEM_WEBHOOK_SECRET`, `REDIS_PASSWORD`, `RUNTIME_API_TOKEN`, `VEXA_MCP_DELEGATION_SECRET` | chart (`secrets.existingSecretName`), transcription                                      |
| `vexa-tts`                     | `TTS_API_TOKEN`, `API_KEYS` (the same value as a JSON list)                                                                                                                                                                                                 | meeting-api (handed to voice bots), vexa-tts                                             |
| `vexa-s3`                      | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`                                                                                                                                                                                                                | chart (`storage.s3.existingSecret`), versitygw root user                                 |
| `vexa-tenant-hivecommons-hive` | `api-key`                                                                                                                                                                                                                                                   | hive's hive (hosted hive `hosted-available-oke-11-placeholder-r05x`); scopes `bot`, `tx` |
| `postgres-credentials`         | chart-managed                                                                                                                                                                                                                                               | postgres                                                                                 |

The admin credential is `ADMIN_API_TOKEN` (header `X-Admin-API-Key` on admin-api). Following
the upstream Kubernetes docs, it is minted at install time and kept in `vexa-admin`.

## Install / upgrade

```bash
git clone https://github.com/hivecommons/vexa.git /tmp/hivecommons-vexa
git -C /tmp/hivecommons-vexa checkout a985e08c91e587ba83b491d2cbb164288bd42414   # quorum.vexaCommit in ../base/values.yaml
KUBE_CONTEXT=hive-oke VEXA_CHART=/tmp/hivecommons-vexa/deploy/helm/charts/vexa ./install.sh
KUBE_CONTEXT=hive-oke bash ../base/smoke.sh
```

`install.sh` adds any `vexa-admin` key a newer chart needs (random value, existing keys never
change), then runs `helm upgrade --install --wait`.

Chart 0.13 refuses the database password the 0.12 chart published (`postgres`): admin-api and
meeting-api do not boot with it. The chart's fix is a `post-upgrade` hook, but `--wait` waits
for those Pods first, so the first 0.12 to 0.13 upgrade never finishes alone. On hive-oke this was
done by hand while helm waited (2026-11-15): `ALTER ROLE postgres` with a new random password over
the postgres Pod's local socket, the same value into Secret `postgres-credentials`, then the
crashing Pods deleted. The hook then ran and rotated it once more. Later upgrades are not affected.

New tenant: run admin-api `POST /admin/users` (with `max_concurrent_bots`), then
`POST /admin/users/{id}/tokens` with `{"scopes": ["bot", "tx"]}`, from inside the admin-api Pod
(see `install.sh`). Store the key in `vexa-tenant-<tenant>`.

## Rebuilding from hivecommons/vexa main

1. Land the change on hivecommons/vexa `main` (a PR, merged with a merge commit). The daily
   `quorum-upstream-sync.yml` merge of upstream `main` has been paused since 2026-12-27
   ([docs/vexa-fork-strategy.md](../../docs/vexa-fork-strategy.md)), so until the port onto
   upstream's 1.0 tree an upstream fix also has to be landed this way, as a cherry-pick.
2. A push to `main` builds that commit (`quorum-images.yml`, `source=main`). To build by hand:
   `gh workflow run quorum-images.yml --repo hivecommons/vexa --ref main -f source=main -f ref=main`
   (or `-f ref=<sha>`).
3. The run's summary and its `digests` artifact list each image as
   `ghcr.io/hivecommons/vexa-<name>:main-<short sha>-quorum@sha256:...` with both platforms.
4. Open a PR here that sets `quorum.vexaCommit`, every tag and digest in `../base/values.yaml`,
   and the transcription images in `../base/transcription.yaml` and
   `transcription-rt-cpu.yaml`. Pin `main-<short sha>-quorum` plus the digest, never the moving
   `main-quorum`. Then check out that commit and run `install.sh` and `../base/smoke.sh`.

`source=release` (upstream release tag + our patches, `<tag>-quorum.N`) still exists for the
bot images, and with `images=all` for the control plane. It works only while our patches apply
to the release tag.

## Rollback

This reverts the Vexa chart only. To roll back a change to anything else under `deploy/`, follow
[Rolling back the meetings service](../../runbooks/meeting-degraded.md#rolling-back-the-meetings-service).

To the previous Helm revision (Secrets, PVCs and the tenant key are kept):

```bash
helm --kube-context hive-oke -n meetings history vexa
helm --kube-context hive-oke -n meetings rollback vexa <revision> --wait
```

The database is not rolled back: services migrate its schema forward at startup. Before the
0.12 to 0.13 upgrade a `pg_dumpall` was saved on the postgres volume
(`/var/lib/postgresql/data/backup/`).

To remove everything:

```bash
helm --kube-context hive-oke uninstall vexa -n meetings
kubectl --context hive-oke delete namespace meetings   # also deletes PVCs, Secrets, tenant keys
```
