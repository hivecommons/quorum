# Roadmap

The founding [RFC (#1)](https://github.com/hivecommons/quorum/issues/1) is the roadmap of record: its phases 0–4 all shipped and closed ([#3](https://github.com/hivecommons/quorum/issues/3), [#4](https://github.com/hivecommons/quorum/issues/4), [#5](https://github.com/hivecommons/quorum/issues/5), [#6](https://github.com/hivecommons/quorum/issues/6)). This file records what happens to the RFC's tail and where forward work is tracked, so nothing stays implied-pending. When a forward item is decided, track it as an issue and link it here.

## Calendar auto-join (the RFC's tail)

The RFC's phase list ends with "Calendar auto-join comes after." The decision on that tail ([#207](https://github.com/hivecommons/quorum/issues/207)) is:

- **Next increment: scheduled join ([#217](https://github.com/hivecommons/quorum/issues/217)).** A join-at-time capability so hive, a cron job or a person can pre-schedule a meeting URL that quorum joins at start time, under the existing join-notice and consent rules. This removes the human-at-start-time step — the actual adoption friction — at a fraction of the consent and credential surface of calendar integration.
- **Calendar auto-join is deferred, not implied-pending.** Full per-tenant calendar integration stays open as a later phase, to be revisited once scheduled join is in use and real calendars prove necessary.
- **Until then, the interface is the manual hand-off:** a person pastes the meeting URL into `meeting.join` (README, "How hive runs it"), or on Discord asks with `/hive join` and hive approves.

## betty-sim, the end-to-end voice harness

betty-sim ([#108](https://github.com/hivecommons/quorum/issues/108)) is the only harness that runs quorum's real voice loop end to end. The decision on its role ([#222](https://github.com/hivecommons/quorum/issues/222)) is:

- **It is the audio-path release check.** Before a release whose changes touch `src/audio.ts`, `src/discord/`, `src/tts.ts`, `src/transcribe.ts` or the transcription, TTS or noise configuration, the realistic batteries run against the candidate build and the scorecard is kept with the release. The procedure is [runbooks/audio-path-release-check.md](../runbooks/audio-path-release-check.md).
- **It is not a CI gate and it is not retired.** By design it cannot run in CI (it refuses to run without `--confirm` and needs the live `testing-betty` Discord server), and it stays maintained as the only check that would catch a say-quality or transcription-path regression between real meetings. Between audio-path releases it doubles as a dogfood run, so drift in the surrounding services is caught before it is mistaken for a release regression.
