# Roadmap

The founding [RFC (#1)](https://github.com/hivecommons/quorum/issues/1) is the roadmap of record: its phases 0–4 all shipped and closed ([#3](https://github.com/hivecommons/quorum/issues/3), [#4](https://github.com/hivecommons/quorum/issues/4), [#5](https://github.com/hivecommons/quorum/issues/5), [#6](https://github.com/hivecommons/quorum/issues/6)). This file keeps the narrative for the RFC's tail decisions, and nothing more. It is not an index of forward work.

## Where forward work is tracked

The issue tracker is the source of truth for forward work; this file keeps no per-item list of it. Hand-maintained indexes in this repo have drifted twice ([#195](https://github.com/hivecommons/quorum/issues/195), [#221](https://github.com/hivecommons/quorum/issues/221)), so the roadmap deliberately maintains none. Where this file and the tracker disagree, the tracker wins.

- **Candidates** are issues labelled [`roadmap`](https://github.com/hivecommons/quorum/issues?q=is%3Aissue+label%3Aroadmap): the open ones are the forward-work queue, and closing one records its outcome.
- **Decided** items carry the [`approved-direction`](https://github.com/hivecommons/quorum/issues?q=is%3Aissue+label%3Aapproved-direction) label or close with the decision recorded in the issue.
- **Decision records** live in the docs they change — [docs/contract.md](contract.md), the README, or a dedicated file such as [vexa-fork-strategy.md](vexa-fork-strategy.md) — rather than in a list copied here.

## Calendar auto-join (the RFC's tail)

The RFC's phase list ends with "Calendar auto-join comes after." The decision on that tail ([#207](https://github.com/hivecommons/quorum/issues/207)) is:

- **Scheduled join shipped ([#217](https://github.com/hivecommons/quorum/issues/217), [PR #238](https://github.com/hivecommons/quorum/pull/238)).** `meeting.schedule`, `schedule.list` and `schedule.cancel` let hive, a cron job or a person pre-schedule a meeting URL that quorum joins at start time, under the existing join-notice and consent rules. This removed the human-at-start-time step — the actual adoption friction — at a fraction of the consent and credential surface of calendar integration.
- **Calendar auto-join is deferred, not implied-pending.** Full per-tenant calendar integration stays open as a later phase, to be revisited now that scheduled join is in use, if real calendars prove necessary.
- **Ad-hoc joins remain the manual hand-off:** a person pastes the meeting URL into `meeting.join` (README, "How hive runs it"), or on Discord asks with `/hive join` and hive approves.

## Release-bundle platform support

The decision on the release bundle's platform matrix ([#248](https://github.com/hivecommons/quorum/issues/248)) is:

- **Supported: Linux — glibc and musl — on amd64 and arm64.** That is what CI smoke-tests before every release, and it is stated in the README's "Release bundle" section next to the Node 22 floor.
- **Other operating systems are a documented degraded mode, not a promise.** The bundle runs on macOS and Windows with everything except Discord; Discord answers `platform_unavailable` until `@snazzah/davey` is installed next to the bundle. Widening the matrix (davey publishes prebuilt binaries for both) is a follow-up only if a real non-Linux consumer appears.
