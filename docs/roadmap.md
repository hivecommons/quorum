# Roadmap

The founding [RFC (#1)](https://github.com/hivecommons/quorum/issues/1) is the roadmap of record: its phases 0–4 all shipped and closed ([#3](https://github.com/hivecommons/quorum/issues/3), [#4](https://github.com/hivecommons/quorum/issues/4), [#5](https://github.com/hivecommons/quorum/issues/5), [#6](https://github.com/hivecommons/quorum/issues/6)). This file records what happens to the RFC's tail and where forward work is tracked, so nothing stays implied-pending. When a forward item is decided, track it as an issue and link it here.

## Calendar auto-join (the RFC's tail)

The RFC's phase list ends with "Calendar auto-join comes after." The decision on that tail ([#207](https://github.com/hivecommons/quorum/issues/207)) is:

- **Next increment: scheduled join ([#217](https://github.com/hivecommons/quorum/issues/217)).** A join-at-time capability so hive, a cron job or a person can pre-schedule a meeting URL that quorum joins at start time, under the existing join-notice and consent rules. This removes the human-at-start-time step — the actual adoption friction — at a fraction of the consent and credential surface of calendar integration.
- **Calendar auto-join is deferred, not implied-pending.** Full per-tenant calendar integration stays open as a later phase, to be revisited once scheduled join is in use and real calendars prove necessary.
- **Until then, the interface is the manual hand-off:** a person pastes the meeting URL into `meeting.join` (README, "How hive runs it"), or on Discord asks with `/hive join` and hive approves.

## Release-bundle platform support

The decision on the release bundle's platform matrix ([#248](https://github.com/hivecommons/quorum/issues/248)) is:

- **Supported: Linux — glibc and musl — on amd64 and arm64.** That is what CI smoke-tests before every release, and it is stated in the README's "Release bundle" section next to the Node 22 floor.
- **Other operating systems are a documented degraded mode, not a promise.** The bundle runs on macOS and Windows with everything except Discord; Discord answers `platform_unavailable` until `@snazzah/davey` is installed next to the bundle. Widening the matrix (davey publishes prebuilt binaries for both) is a follow-up only if a real non-Linux consumer appears.

## Meeting language

The decision on the speech stack's language posture ([#267](https://github.com/hivecommons/quorum/issues/267)) is:

- **English-only for now.** The speech path — Discord and companion audio transcribed through the Whisper service, spoken replies synthesized through Kokoro — runs English-only models: faster-whisper `base.en` for transcription today, the Parakeet replacement decided in [#205](https://github.com/hivecommons/quorum/issues/205) (`sherpa-onnx-nemo-parakeet-tdt-0.6b-v3`, benched against `sherpa-onnx-whisper-base.en`) likewise English-only, and Kokoro's English voice set (`kokoro-en-v0_19`, default voice `af_heart`) for `say`. The README's `QUORUM_TRANSCRIBE_LANGUAGE` row is corrected to say the variable only has effect when the backing model is multilingual.
- **Multilingual support is deferred, not implied-pending.** It is revisited when a consumer needs it — most plausibly the standalone second-consumer direction ([#209](https://github.com/hivecommons/quorum/issues/209)) whose meetings will not all be English — and folds into #205's step-2 model choice if the bench shows a multilingual variant that holds the accuracy bar.
- **Until then, the posture is stated, not implied:** the README ("Meeting language", under Platforms) and docs/contract.md say the speech path is English-only, so no consumer discovers the limit from a config row that implies otherwise.
