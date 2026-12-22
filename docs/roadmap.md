# Roadmap

The founding [RFC (#1)](https://github.com/hivecommons/quorum/issues/1) is the roadmap of record: its phases 0–4 all shipped and closed ([#3](https://github.com/hivecommons/quorum/issues/3), [#4](https://github.com/hivecommons/quorum/issues/4), [#5](https://github.com/hivecommons/quorum/issues/5), [#6](https://github.com/hivecommons/quorum/issues/6)). This file records what happens to the RFC's tail and where forward work is tracked, so nothing stays implied-pending. When a forward item is decided, track it as an issue and link it here.

## Calendar auto-join (the RFC's tail)

The RFC's phase list ends with "Calendar auto-join comes after." The decision on that tail ([#207](https://github.com/hivecommons/quorum/issues/207)) is:

- **Next increment: scheduled join ([#217](https://github.com/hivecommons/quorum/issues/217)).** A join-at-time capability so hive, a cron job or a person can pre-schedule a meeting URL that quorum joins at start time, under the existing join-notice and consent rules. This removes the human-at-start-time step — the actual adoption friction — at a fraction of the consent and credential surface of calendar integration.
- **Calendar auto-join is deferred, not implied-pending.** Full per-tenant calendar integration stays open as a later phase, to be revisited once scheduled join is in use and real calendars prove necessary.
- **Until then, the interface is the manual hand-off:** a person pastes the meeting URL into `meeting.join` (README, "How hive runs it"), or on Discord asks with `/hive join` and hive approves.

## Participant-privacy posture

The decision on the standalone consumer's missing consent story ([#240](https://github.com/hivecommons/quorum/issues/240)) is Option A, the notice floor:

- **Quorum posts a join notice itself** (`QUORUM_JOIN_NOTICE`, on by default): one chat line when a meeting first goes live, so a participant is told a bot is recording even when no consumer posts a consent notice. A consumer that posts its own (hive, from `meetings.consent_text`) sets it `off`.
- **The data-handling story is documented, not assumed:** [docs/data-handling.md](data-handling.md) is the data map, per-hop retention, the erase semantics of `meeting.delete` (including what it cannot reach), and the obligations a standalone operator takes on.
- **Consent enforcement stays a consumer responsibility where a consumer exists** — hive remains the policy point (contract section 2); the floor only guarantees the participant is told.
