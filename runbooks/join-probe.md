# Runbook: the join probe went red

`quorum probe` (see README, "Join probe") joins a disposable meeting on each
configured platform through the shared Vexa deployment and asserts, within
bounds, that the bot goes live and a transcript segment arrives. CI runs it
nightly through `.github/workflows/quorum-join-probe.yml`; a failed scheduled
run is the alert — there is no separate notification channel. This is the
project's early warning for platform drift, the RFC's top risk: platforms
change their web clients, bot joins break, and `/healthz` stays green while
meetings lose their transcript (see [meeting-degraded.md](meeting-degraded.md)).

## Read the run

A green scheduled run does not by itself mean a platform was probed. Until the
[Setup](#setup-owner) secrets exist the `probe` job passes without joining anything
and carries the notice `join probe not configured: ... Skipping.`; the target
lines in that run belong to the `selftest` job, which only talks to the bundled
fake gateway. Read the `probe` job's log before using a green run to rule out
platform drift.

The run's log ends with one line per target:

```
probe meet (google_meet): ok - live in 4.6s, first segment in 38.9s
probe zoom (zoom): FAILED - no transcript segment within 240s of going live (the bot was live; was anything audible in the room?)
join probe: 1/2 targets ok
```

| Failure text                                                            | Meaning                                                                                                                                                                                          | Go to                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| `not a meeting URL: ...`                                                | The `JOIN_PROBE_<PLATFORM>_URL` secret is wrong                                                                                                                                                  | [Setup](#setup-owner)                   |
| `the bot ended as ... before going live (...)`                          | The bot finished before live; the parenthesized reason names the shape — `platform_join_refused` (the platform refused the guest bot), `lobby_timeout` (never admitted), or a Vexa failure stage | [One platform](#one-platform)     |
| `the bot never went live within Ns (last status: ...)`                  | The bot stuck before live — lobby, or a join that never completed                                                                                                                                | [One platform](#one-platform)     |
| `no transcript segment within Ns of going live (the bot was live; ...)` | The bot joined but nothing it heard became a segment                                                                                                                                             | [Silent room](#silent-room-first) |
| Vexa answered 401/403 on the join                                       | The API key or its permissions changed                                                                                                                                                           | [Setup](#setup-owner)                   |
| Every target failed, including the room that never changes              | Not platform drift: the deployment or the credentials                                                                                                                                            | [All platforms](#all-platforms)   |

## Silent room first

Before diagnosing drift, check the room itself. The probe can only see a
transcript segment when something is audible: each standing test room needs a
scripted second participant or a continuous audio source that runs at probe
time. A red `no transcript segment` with `the bot was live` in the same line is
usually the room's audio source having stopped, not a Vexa or platform change.
Restart it and re-run the workflow (workflow_dispatch on
`quorum-join-probe.yml`) before digging further.

## One platform

One red platform is the drift this probe exists to catch — the platform's web
client changed under Vexa's bot, or a newly deployed Vexa build broke it.

1. Check whether the deployed Vexa build changed since the last green run. The
   deployment runs the exact tags pinned in this repo's Helm values:
   `git log -p -- deploy/base/values.yaml` shows when `quorum.vexaCommit` and
   the image tags last moved, and comparing the old and new commit in
   [hivecommons/vexa](https://github.com/hivecommons/vexa/commits/main) lists
   the changes that came with them. If the pin did not move, suspect the
   platform's web client. Do not look for a `quorum-upstream-sync` run from
   that morning: the daily upstream sync has been paused since 2026-12-27
   ([docs/vexa-fork-strategy.md](../docs/vexa-fork-strategy.md)), so the fork
   changes only through its own commits until the port onto upstream's 1.0
   tree lands.
2. Re-run the probe once by hand (`workflow_dispatch`) to rule out a transient.
3. If it is still red, the deployment is running a bot that cannot join that
   platform. Mitigation is [rolling the meetings service
   back](meeting-degraded.md#rolling-back-the-meetings-service), and an
   issue on hivecommons/vexa naming the platform, the failure text and the
   deployed `quorum.vexaCommit`. Meetings on the other platforms are
   unaffected; meetings on the broken platform will fail the same way for
   users — treat it as user-impacting.
4. A leftover probe bot (a run that crashed before leaving) does not cause
   this: the probe stops a leftover and retries the join once. If a bot is
   nevertheless stuck, stop it through the Vexa API and re-run.

## All platforms

Every target red, including the one that never changes, means the shared
deployment or the credentials, not platform drift:

- Is the gateway reachable from the runner, and is the `JOIN_PROBE_VEXA_URL`
  secret still its address?
- Did the API key rotate or lose its permissions (401/403 on the join)?
- Check the Vexa deployment itself (bot pods, gateway health) before blaming
  the platforms.

## Setup (owner)

The probe needs, as repository secrets in hivecommons/quorum:

| Secret | Value |
| --- |
| `JOIN_PROBE_VEXA_URL` | The shared Vexa gateway's base URL, reachable from GitHub runners |
| `JOIN_PROBE_VEXA_API_KEY` | A **probe-dedicated** Vexa API key allowed to create bots on that gateway — not the tenant key the production deployment serves meetings with. The probe stops bots and deletes transcripts for whatever meeting its target URLs name, so a key shared with production would let one wrong `JOIN_PROBE_<PLATFORM>_URL` destroy a real same-tenant meeting's bot and transcript |
| `JOIN_PROBE_MEET_URL`, `JOIN_PROBE_TEAMS_URL`, `JOIN_PROBE_ZOOM_URL` | One standing test-room URL per platform (passcode included where the room has one); each room needs an audible participant at probe time |

Until the two gateway secrets and at least one platform URL are set, the
nightly job skips with a notice instead of failing. The workflow probes
whichever `JOIN_PROBE_<PLATFORM>_URL` secrets are set, so the minimum viable
standing configuration is one platform — the gateway URL, the probe-dedicated
key and that platform's room — with the other platforms added room by room
([#473](https://github.com/hivecommons/quorum/issues/473)); the full
three-platform matrix is not a precondition for the guard to exist. Rooms that
stay open (a standing test room per platform) are the simplest setup; a
scripted second participant that joins, speaks and leaves is better but needs
its own credentials. When this setup is actually wanted is tracked in
[docs/roadmap.md](../docs/roadmap.md), "The join probe's standing
configuration".

The daily upstream sync has been paused since 2026-12-27 and resumes only after
the port ([docs/vexa-fork-strategy.md](../docs/vexa-fork-strategy.md)). Once it
runs again, to also run the probe right after each sync (rather than only at
the nightly cron), the `quorum-upstream-sync` workflow in hivecommons/vexa
needs a step dispatching this repository's `quorum.join-probe.v1` event —
`gh workflow run quorum-join-probe.yml -R hivecommons/quorum` — which needs a
token with `actions: write` on hivecommons/quorum stored in hivecommons/vexa.
That wiring is an owner step: it touches repository secrets and the vexa
workflow files, which a maintainer must push.
