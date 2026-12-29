# Roadmap

The founding [RFC (#1)](https://github.com/hivecommons/quorum/issues/1) is the roadmap of record: its phases 0–4 all shipped and closed ([#3](https://github.com/hivecommons/quorum/issues/3), [#4](https://github.com/hivecommons/quorum/issues/4), [#5](https://github.com/hivecommons/quorum/issues/5), [#6](https://github.com/hivecommons/quorum/issues/6)). This file keeps the narrative for the RFC's tail decisions, and nothing more. It is not an index of forward work.

## Where forward work is tracked

The issue tracker is the source of truth for forward work; this file keeps no per-item list of it. Hand-maintained indexes in this repo have drifted twice ([#195](https://github.com/hivecommons/quorum/issues/195), [#221](https://github.com/hivecommons/quorum/issues/221)), so the roadmap deliberately maintains none. Where this file and the tracker disagree, the tracker wins.

- **Candidates** are issues labelled [`roadmap`](https://github.com/hivecommons/quorum/issues?q=is%3Aissue+label%3Aroadmap): the open ones are the forward-work queue, and closing one records its outcome.
- **Decided** items carry the [`approved-direction`](https://github.com/hivecommons/quorum/issues?q=is%3Aissue+label%3Aapproved-direction) label or close with the decision recorded in the issue.
- **Decision records** live in the docs they change — [docs/contract.md](contract.md), the README, or a dedicated file such as [vexa-fork-strategy.md](vexa-fork-strategy.md) — rather than in a list copied here.

## The second-consumer signal

Several decisions recorded below are deferred on demand from a consumer quorum does not have yet. Quorum cannot observe that demand by itself: it collects no usage telemetry (the participant-privacy posture behind [docs/data-handling.md](data-handling.md)), so a standalone deployment could be running today and the revisit conditions would never know. The decision on what counts as the signal, and what happens when it fires ([#445](https://github.com/hivecommons/quorum/issues/445)), is:

- **A second consumer is a deployment that says so.** The signal is a standalone deployment — anyone running quorum without hive — opening an issue or pull request in this tracker, or self-identifying in a support thread (the [Hive Commons Discord](https://hivecommons.dev/discord) or community meeting that [CONTRIBUTING.md](../CONTRIBUTING.md) links). What the deployment runs on does not gate the signal: a deployer on Windows asking for the release bundle counts the same way an integrator whose meetings are not English asking for multilingual speech does.
- **When the signal fires, the deferred items become issues, not re-opened decisions.** Each demand-gated deferral below — calendar auto-join ([#207](https://github.com/hivecommons/quorum/issues/207)), the scheduled-join persistence decision ([#217](https://github.com/hivecommons/quorum/issues/217)'s in-memory default), multilingual speech ([#267](https://github.com/hivecommons/quorum/issues/267)), the non-Linux bundle matrix ([#248](https://github.com/hivecommons/quorum/issues/248)), a Vexa chat edit route ([#468](https://github.com/hivecommons/quorum/issues/468)) — is filed as its own `roadmap`-labelled issue at that point, carrying what the consumer actually asked for, and is decided there. Until the signal fires they are declined-until-demand, not implied-pending: nothing in the tracker waits on them.
- **The tracker stays the only listening mechanism.** No usage telemetry is added to make the signal self-firing. The README's standalone section points a standalone deployer at the tracker for help, so the channel that carries the signal is one a deployer already finds.

## Calendar auto-join (the RFC's tail)

The RFC's phase list ends with "Calendar auto-join comes after." The decision on that tail ([#207](https://github.com/hivecommons/quorum/issues/207)), corrected where it rested on an adoption that has not happened ([#457](https://github.com/hivecommons/quorum/issues/457)), is:

- **Scheduled join shipped ([#217](https://github.com/hivecommons/quorum/issues/217), [PR #238](https://github.com/hivecommons/quorum/pull/238)) — as a surface for consumers without their own scheduler, not for hive.** `meeting.schedule`, `schedule.list` and `schedule.cancel` let a cron job, a person or a standalone deployment pre-schedule a meeting URL that quorum joins at start time, under the existing join-notice and consent rules. This removed the human-at-start-time step — the actual adoption friction — at a fraction of the consent and credential surface of calendar integration. Hive, the consumer the surface was named for, does not use it: hive's Calendar runs its own scheduler that checks start times and sends hive in shortly before each one, the same way an ad-hoc join does. No consumer exercises the surface today.
- **The durability default is demand-gated, not awaiting proof of insufficiency.** [#217](https://github.com/hivecommons/quorum/issues/217)'s default held schedules in memory, with the caller re-arming what it still needs on boot and a small state file "only if that proves insufficient" — but the consumer it named for re-arming never arms schedules, so nothing can fire that condition. The in-memory note stands in [docs/contract.md](contract.md), scoped to the consumers the surface serves; the state-file revisit is triggered by a real consumer scheduling a join — the [second-consumer signal](#the-second-consumer-signal) — and until then is declined-until-demand, not implied-pending.
- **Calendar auto-join is deferred, not implied-pending.** Full per-tenant calendar integration stays open as a later phase, to be revisited when a real consumer of scheduled join asks for it — the second-consumer signal, not on the in-use assumption the old revisit condition carried, which no consumer satisfies.
- **Ad-hoc joins remain the manual hand-off:** a person pastes the meeting URL into `meeting.join` (README, "How hive runs it"), or on Discord asks with `/hive join` and hive approves.

## The Vexa a standalone consumer runs

The decision on which Vexa a standalone consumer runs ([#255](https://github.com/hivecommons/quorum/issues/255), following [#209](https://github.com/hivecommons/quorum/issues/209), which left "your Vexa deployment" undefined) is:

- **A self-hosted upstream Vexa is the supported choice.** It serves everything quorum needs except the two gaps below, recorded route by route in [docs/vexa-compatibility.md](vexa-compatibility.md).
- **Two gaps still need the fork:** spoken replies (`say`, `say.tone`) and, on pre-1.0 upstream, Teams in-meeting chat. Zoom in-meeting chat is not a fork gap: no pre-1.0 Vexa serves it, the fork included, and it arrives with upstream's 1.0 tree ([below](#the-two-chat-gaps-on-vexa)). The page shrinks as the fork's port onto upstream's 1.0 tree and the upstream offers cut from it land — the [#206](https://github.com/hivecommons/quorum/issues/206) queue re-sequenced by [#438](https://github.com/hivecommons/quorum/issues/438), recorded in [vexa-fork-strategy.md](vexa-fork-strategy.md).

## The two chat gaps on Vexa

The decision on Zoom in-meeting chat and `chat.edit` ([#468](https://github.com/hivecommons/quorum/issues/468), option C of that issue) is:

- **Zoom chat is wanted, and arrives with the port.** Without it neither quorum's join notice ([#240](https://github.com/hivecommons/quorum/issues/240)) nor a consumer's own consent text can be posted in a Zoom meeting. Upstream's 1.0 tree already has a Zoom chat reader and sender ([vexa-compatibility.md](vexa-compatibility.md)), so there is no patch to write: the fork gets them when it is ported onto 1.0 ([hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)). No Zoom chat sender is added to the pre-1.0 fork in the meantime, because the port would replace it. Quorum needs no code change: `chat.post` and the `chat` events already use the same routes and frames for every Vexa platform.
- **Until a ported Vexa is deployed, the Zoom notice is the operator's to give** (for example in the meeting invite). Upstream has not tried the Zoom reader or sender in a live meeting, so the gap is closed when a `chat.post` with `confirm:true` answers `confirmed` in a real Zoom meeting, not when the port merges.
- **A Vexa edit route is deferred, not implied-pending.** `chat.edit` is served only by Discord, and no Vexa, 1.0 included, has an edit route, so this would be new Vexa API surface. Hive calls `chat.edit` to animate its live progress line; on a Vexa platform it gets no message id, keeps the static line and posts the answer normally. Until the [second-consumer signal](#the-second-consumer-signal) fires, the route is declined-until-demand.

## The join probe's standing configuration

The decision on the early warning itself — the nightly join probe being inert because its setup never happened ([#406](https://github.com/hivecommons/quorum/issues/406), Option B, `approved-direction`) — is:

- **The probe stays unconfigured until a firing condition, not "for now".** #406's Option B deferred setting the `JOIN_PROBE_*` secrets and left its revisit condition ("reopen when dedicated probe accounts exist") tracked nowhere. That condition is now concrete: **the Vexa 1.0 port landing in the shared deployment** ([#438](https://github.com/hivecommons/quorum/issues/438), [vexa-fork-strategy.md](vexa-fork-strategy.md); the port is [hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)) — the moment the bot-facing code every Meet, Teams and Zoom meeting depends on changes in one step — or dedicated probe accounts becoming available, whichever comes first. Until one fires, every scheduled run skips with a notice and concludes `success`, so a green nightly run proves nothing about platforms ([runbooks/join-probe.md](../runbooks/join-probe.md), "Read the run").
- **This deferral does not ride the second-consumer signal.** Unlike the demand-gated deferrals above, the probe is quorum's own guard for drift its shared deployment is exposed to, and the drift event on the calendar — the port — is not something to wait on a consumer for. When the condition fires, the setup is filed as its own `roadmap`-labelled issue carrying what fired it, and decided there.
- **The owner step the condition fires is the minimum viable probe, not the full three-platform matrix #406's Option A implied.** The workflow probes whichever `JOIN_PROBE_<PLATFORM>_URL` secrets are set, so one platform — one standing test room with an audible source, plus the gateway URL and a probe-dedicated key — is a valid standing configuration, and the other platforms can be added room by room. The checklist stays [runbooks/join-probe.md](../runbooks/join-probe.md)'s Setup section, which also carries the port's second wiring step: dispatching `quorum.join-probe.v1` so the drift is caught the morning the port deploys rather than at the next nightly run.
- **Until then, the posture is stated, not implied:** the README's "Join probe" section says the nightly run joins nothing today, so no newcomer reading README and this file believes a synthetic guard is running.

## Release-bundle platform support

The decision on the release bundle's platform matrix ([#248](https://github.com/hivecommons/quorum/issues/248)) is:

- **Supported: Linux — glibc and musl — on amd64 and arm64.** That is what CI smoke-tests before every release, and it is stated in the README's "Release bundle" section next to the Node 22.19 floor.
- **Other operating systems are a documented degraded mode, not a promise.** The bundle runs on macOS and Windows with everything except Discord; Discord answers `platform_unavailable` until `@snazzah/davey` is installed next to the bundle. Widening the matrix (davey publishes prebuilt binaries for both) is a follow-up only if a real non-Linux consumer appears.

## Self-hosted audio services

The decision on the standalone direction's missing STT/TTS leg — the services behind `QUORUM_TRANSCRIBE_URL` and `QUORUM_TTS_URL` existed only as hive-cluster manifests, so Discord and the companion were not actually reachable standalone ([#263](https://github.com/hivecommons/quorum/issues/263)) — is:

- **[`deploy/selfhost/`](../deploy/selfhost/README.md) is the supported self-host story for the non-Vexa platforms.** A docker-compose recipe running the same Whisper (`vexa-transcription-cpu`, `small` baked in) and Kokoro-FastAPI images the shared cluster serves, digest-pinned on the cluster's own build, with a smoke test CI runs on both architectures when the recipe changes and weekly. With it, Discord and the companion run end to end with no Vexa and no hive infrastructure — the fallback platforms [#255](https://github.com/hivecommons/quorum/issues/255) leans on are now real.
- **Any OpenAI-compatible services satisfying the shapes [docs/contract.md](contract.md) fixes remain supported.** The recipe is the convenience; the contract (`/v1/audio/transcriptions` with `prompt`/`hotwords`, `/v1/audio/speech` answering 24 kHz mono PCM) is the requirement.
- **Naming tested off-the-shelf servers without a recipe, and scoping standalone to transcript-less Discord, were not taken:** the reusable-server direction ([#209](https://github.com/hivecommons/quorum/issues/209)) needs at least one platform a second consumer can run end to end, and the components were already open source and running in production shape — the recipe was the last missing piece.

## Meeting language

The decision on the speech stack's language posture ([#267](https://github.com/hivecommons/quorum/issues/267)) is:

- **English-only for now.** The speech path — Discord and companion audio transcribed through the Whisper service, spoken replies synthesized through Kokoro — runs English-only models: faster-whisper `base.en` for transcription and Kokoro's English voice set (`kokoro-en-v0_19`, default voice `af_heart`) for `say`. The Parakeet candidate under evaluation in [#205](https://github.com/hivecommons/quorum/issues/205) (`sherpa-onnx-nemo-parakeet-tdt-0.6b-v3`) is not adopted; its [model card](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) lists 25 European languages, but only its English has been benched, and so far only against `sherpa-onnx-whisper-base.en`. The README's `QUORUM_TRANSCRIBE_LANGUAGE` row is corrected to say the variable only has effect when the backing model is multilingual.
- **Multilingual support is deferred, not implied-pending.** It is revisited when a consumer needs it — most plausibly the standalone second-consumer direction ([#209](https://github.com/hivecommons/quorum/issues/209)) whose meetings will not all be English — and folds into #205's step-2 model choice if a bench in the languages concerned shows a multilingual model that holds the accuracy bar.
- **Until then, the posture is stated, not implied:** the README ("Meeting language", under Platforms) and docs/contract.md say the speech path is English-only, so no consumer discovers the limit from a config row that implies otherwise.

## betty-sim, the end-to-end voice harness

betty-sim ([#108](https://github.com/hivecommons/quorum/issues/108)) is the only harness that runs quorum's real voice loop end to end. The decision on its role ([#222](https://github.com/hivecommons/quorum/issues/222)) is:

- **It is the audio-path release check.** Before a release whose changes touch `src/audio.ts`, `src/discord/`, `src/tts.ts`, `src/transcribe.ts` or the transcription, TTS or noise configuration, the realistic batteries run against the candidate build and the scorecard is kept with the release. The procedure is [runbooks/audio-path-release-check.md](../runbooks/audio-path-release-check.md).
- **It is not a CI gate and it is not retired.** By design it cannot run in CI (it refuses to run without `--confirm` and needs the live `testing-betty` Discord server), and it stays maintained as the only check that would catch a say-quality or transcription-path regression between real meetings. Between audio-path releases it doubles as a dogfood run, so drift in the surrounding services is caught before it is mistaken for a release regression.
