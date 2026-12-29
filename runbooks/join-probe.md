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
[Setup](#setup) secrets exist the `probe` job passes without joining anything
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
| `not a meeting URL: ...`                                                | The `JOIN_PROBE_<PLATFORM>_URL` secret is wrong                                                                                                                                                  | [Setup](#setup)                   |
| `the bot ended as ... before going live (...)`                          | The bot finished before live; the parenthesized reason names the shape — `platform_join_refused` (the platform refused the guest bot), `lobby_timeout` (never admitted), or a Vexa failure stage | [One platform](#one-platform)     |
| `the bot never went live within Ns (last status: ...)`                  | The bot stuck before live — lobby, or a join that never completed                                                                                                                                | [One platform](#one-platform)     |
| `no transcript segment within Ns of going live (the bot was live; ...)` | The bot joined but nothing it heard became a segment                                                                                                                                             | [Silent room](#silent-room-first) |
| Vexa answered 401/403 on the join                                       | The API key or its permissions changed                                                                                                                                                           | [Setup](#setup)                   |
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
client changed under Vexa's bot, or the morning's upstream sync brought a
change that broke it.

1. Check what changed that morning: the `quorum-upstream-sync` runs in
   [hivecommons/vexa](https://github.com/hivecommons/vexa/actions) list the
   upstream commits pulled, and the deployment's image tag comes from the
   Helm values in this repo (`deploy/`), which pin exact tags.
2. Re-run the probe once by hand (`workflow_dispatch`) to rule out a transient.
3. If it is still red, the deployment is running a bot that cannot join that
   platform. Mitigation is [rolling the meetings service
   back](meeting-degraded.md#rolling-back-the-meetings-service), and an
   issue on hivecommons/vexa naming the platform, the failure text and the
   upstream commits of that morning. Meetings on the other platforms are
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

Until these are set, the nightly job skips with a notice instead of failing.
Rooms that stay open (a standing test room per platform) are the simplest
setup; a scripted second participant that joins, speaks and leaves is better
but needs its own credentials.

To also run the probe right after each daily upstream sync (rather than at the
nightly cron; the sync is paused since 2026-12-27 and resumes after the port —
[docs/vexa-fork-strategy.md](../docs/vexa-fork-strategy.md)), the
`quorum-upstream-sync` workflow in hivecommons/vexa needs a
step dispatching this repository's `quorum.join-probe.v1` event —
`gh workflow run quorum-join-probe.yml -R hivecommons/quorum` — which needs a
token with `actions: write` on hivecommons/quorum stored in hivecommons/vexa.
That wiring is an owner step: it touches repository secrets and the vexa
workflow files, which a maintainer must push.
