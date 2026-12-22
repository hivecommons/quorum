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
