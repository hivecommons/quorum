# Vexa compatibility

The standalone story ([README, "Running quorum without hive"](../README.md#running-quorum-without-hive),
[#209](https://github.com/hivecommons/quorum/issues/209)) tells a second consumer to point
`QUORUM_VEXA_URL` at "your Vexa deployment". This page is what that sentence means, decided in
[#255](https://github.com/hivecommons/quorum/issues/255): **a self-hosted
[Vexa-ai/vexa](https://github.com/Vexa-ai/vexa) is the supported gateway for a standalone
consumer, for everything except spoken replies and Teams in-meeting chat, which on the pre-1.0
line need the [hivecommons/vexa](https://github.com/hivecommons/vexa) fork until the port onto
upstream's 1.0 tree and the upstream offers cut from it land them
([vexa-fork-strategy.md](vexa-fork-strategy.md)).** Two things the fork does not add: no pre-1.0
Vexa serves Zoom chat, and no Vexa serves `chat.edit`. The shared deployment the project itself
runs is that fork; an operator who does not want a hive-built deployment layer runs upstream and
reads the table below, whose "upstream Vexa" column is the pre-1.0 line.

## What works where

Per quorum tool, on the three platforms that go through Vexa (Discord and the companion do not,
and are unaffected):

| Tool                         | upstream Vexa | hivecommons/vexa |
| ---------------------------- | ------------- | ---------------- |
| `meeting.join`               | yes           | yes              |
| `meeting.leave`              | yes           | yes              |
| `meeting.status`             | yes           | yes              |
| `meeting.schedule`           | yes           | yes              |
| `transcript.read`, `segment` | yes           | yes              |
| `chat` events (typed lines)  | Google Meet   | Meet, Teams      |
| `chat.post`                  | Google Meet   | Meet, Teams      |
| `say`                        | no            | yes              |
| `say.tone`                   | no            | yes              |
| `chat.edit`                  | no            | no               |
| `meeting.delete`             | yes           | yes              |

`chat.edit` is served by no Vexa: Vexa's request id is not a message id and it has no edit route,
so quorum has no edit method on the Vexa adapter and answers `platform_unavailable`
([contract.md](contract.md)). It does not depend on which Vexa you run:
upstream's 1.0 tree has no edit route either, and adding one is declined until demand
([roadmap.md](roadmap.md#the-two-chat-gaps-on-vexa)).

Zoom chat is served by neither column: no pre-1.0 Vexa bot has a Zoom chat sender (the fork's
`CHAT_PLATFORMS` is `google_meet`, `jitsi`, `teams`), so `chat.post` on Zoom answers
`platform_unavailable` on upstream and on the fork alike. Upstream's 1.0 tree does have one.
Checked 2026-12-29 at tag `v1.0.2` (`79b9417`) and `main` (`a82aa49`): `CHAT_PLATFORMS` in
`meetings/meeting-api/vexa_meeting_api/outputs/chat/send.py` includes `zoom`, and
`meetings/bot/modules/zoom-capture/src/chat/` reads and writes the chat. That module's README
says neither has been tried in a live meeting. The fork gets it with its port onto 1.0
([roadmap.md](roadmap.md#the-two-chat-gaps-on-vexa)).

The same 1.0 tags list `teams` in `CHAT_PLATFORMS` too, with a reader and sender in
`meetings/bot/modules/teams-capture/src/chat/`. That was read, not run or compared with the
fork's Teams chat patches; the port does that comparison (see below).

Every "no" degrades the same way, by design: `say` answers `platform_unavailable` ("speak is not
available"), `say.tone` answers `{played:false}`, `chat.post` answers `platform_unavailable`
naming the platform, `chat.edit` answers `platform_unavailable` ("editing a chat line is not
available on <platform>"). A standalone consumer on upstream Vexa never sees a hang or a broken
transcript — only tools that say they are not served.

## What quorum asks of Vexa

The whole surface. `test/vexa-compatibility-doc.test.ts` holds these tables to the routes
`src/vexa/client.ts` calls and the frames `src/vexa/adapter.ts` routes on; add a row here when
either changes.

### REST routes

| Route                                                 | Used for                                     |
| ----------------------------------------------------- | -------------------------------------------- |
| `POST /bots`                                          | join (a 409 adopts the running bot)          |
| `GET /bots`                                           | list: adoption, resync, end reasons          |
| `DELETE /bots/{platform}/{native_id}`                 | leave                                        |
| `POST /bots/{platform}/{native_id}/chat`              | `chat.post`                                  |
| `GET /bots/{platform}/{native_id}/chat/{request_id}`  | `chat.post {confirm:true}` (delivery record) |
| `POST /bots/{platform}/{native_id}/speak`             | `say`, `say.tone`                            |
| `DELETE /bots/{platform}/{native_id}/speak`           | `say.cancel` of a line already sent          |
| `GET /bots/{platform}/{native_id}/speak/{request_id}` | `say` confirm (playback record)              |
| `DELETE /meetings/{platform}/{native_id}`             | `meeting.delete`                             |

Auth is one `X-API-Key` with the `bot` and `tx` scopes (the README's configuration row for
`QUORUM_VEXA_API_KEY_FILE` says the same; upstream mints `vxa_…` scoped tokens).

### The /ws feed

One socket at `/ws` (the key in the `x-api-key` header), `subscribe` and `unsubscribe` actions
keyed by `{platform, native_id}`, and these frames:

| Frame                   | Carries                                        |
| ----------------------- | ---------------------------------------------- |
| `transcript`            | `meeting`, `confirmed[]`, `pending[]`          |
| `transcription_segment` | one segment (the older shape; the same fields) |
| `chat_message`          | `sender`, `text`, `timestamp`                  |
| `meeting.status`        | `meeting`, `payload.status`                    |
| `error`                 | `error`                                        |

Statuses quorum maps: `requested` (also `scheduled`), `joining`, `awaiting_admission`,
`needs_help` (also `needs_human_help`, both to a lobby with reason `needs_help`), `active`,
`stopping`, `completed`, `failed`; completion reasons `platform_join_refused` and
`auth_session_missing` map to `blocked`, `awaiting_admission_timeout` to `lobby_timeout`.

## The verification (2026-12-22)

Verified against upstream `main` at `6b26f7b92` — the pre-1.0 snapshot the
[vexa-fork-strategy.md](vexa-fork-strategy.md) decision was taken against; upstream `main` has
since merged its 1.0 tree, so re-verify against it before relying on this page there — by
reading the sealed `api.v1` contract,
the `routes.v1.json` scope rows and the gateway and meeting-api sources. File paths below are in
Vexa-ai/vexa.

- **Join, leave, list, delete.** `POST /bots` accepts every field quorum sends (`platform`,
  `native_meeting_id`, `bot_name`, `recording_enabled`, `automatic_leave.max_wait_for_admission`,
  `voice_agent_enabled`, `passcode`, `meeting_url`, `teams_base_host`;
  `core/gateway/contracts/api.v1/api.schema.json`) and answers the `MeetingResponse` quorum reads
  (`id`, `platform`, `native_meeting_id`, `status`, `completion_reason`, `failure_stage`, `data`;
  `core/meetings/services/meeting-api/src/meeting_api/bot_spawn/service.py`). A duplicate active
  meeting answers 409 — quorum's adopt path. `GET /bots` answers `{meetings:[…]}` with `limit`
  capped at 100, quorum's own cap. `DELETE /bots/{p}/{n}` and `DELETE /meetings/{p}/{n}` are
  served. Every one of these rows scopes to `bot` or `tx` (`core/meetings/routes.v1.json`).
- **The feed.** The `/ws` multiplex (`core/gateway/services/gateway/src/gateway/multiplex.py`)
  takes `x-api-key`, subscribes by `{platform, native_id}`, and forwards the frames above
  verbatim from the redis channels their publishers write (`collector/ingest.py` for `transcript`,
  `collector/chat.py` for `chat_message`, `lifecycle/mount.py` for `meeting.status`).
- **Chat.** `POST …/chat` mints a `request_id`; `GET …/chat/{request_id}` reads the delivery
  ledger — `queued`, `posted`, `failed` with the bot's reason, `unconfirmed` after 60 s
  (`lifecycle/chat_router.py`, `chat_delivery.py`) — exactly what `chat.post {confirm:true}`
  polls, with the same failure reasons quorum's messages name (`no_composer` and friends). The
  line limit is 2000, the same as `QUORUM_CHAT_MAX_CHARS`. But the bot only types lines on
  `google_meet` (and jitsi): `CHAT_PLATFORMS` is `{google_meet, jitsi}`, so Teams and Zoom answer
  422 ("in-meeting chat cannot be sent on '…'"), and captured chat lines — the `chat` events —
  only flow on Meet.
- **Speak — the gap.** `api.v1` declares `POST …/speak` and the gateway forwards it, but
  meeting-api does not serve it: the route sits in the contract-conformance waiver as
  "Voice Agent TTS — a bot-command-channel path (acts.v1 PUBLISH), not meeting-api
  persistence. Deferred with the voice-agent carve; the gateway forwards it."
  (`core/meetings/services/meeting-api/tests/test_contract_conformance.py`, quoted verbatim;
  `tests/test_route_scopes.py` keeps the route in `_KNOWN_UNSERVED`), so it answers 404. There
  is no `GET …/speak/{request_id}` playback record anywhere in `api.v1`. The bot itself can speak (`capture-bridge.ts`, gated on
  `voiceAgentEnabled`) — what is missing is the route that triggers it and the record that
  reports it. The fork carries both (hivecommons/vexa#3, #13), which is why `say` and `say.tone`
  work on the shared deployment. Upstream's declared `DELETE …/speak` (stop) is not served either
  (it is absent from `routes.v1.json`), so on upstream `say.cancel` still drops lines queued at quorum but cannot stop a line
  the bot already started (the adapter logs the failed stop).

The required-patches list for full parity on upstream Vexa is therefore short: the speak route
with its playback ledger, and the Teams chat sender (fork #2, #10, #12, #19). Both are bucket-B
carries that the port plan ([hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483))
ports onto upstream's 1.0 tree — the speak-status route and its ledger outright, the Teams chat
work after diffing against 1.0's own capture module; see
[vexa-fork-strategy.md](vexa-fork-strategy.md), re-sequenced by
[#438](https://github.com/hivecommons/quorum/issues/438). When the offers cut from the ported
line merge upstream, the table above collapses to "yes" and a standalone consumer no longer
needs the fork.

## Limits

This is a route-and-shape verification against pinned sources, not a live one: no meeting was
joined through a self-hosted upstream Vexa to produce it. The nightly join probe
([#208](https://github.com/hivecommons/quorum/issues/208)) covers only the shared
hivecommons/vexa deployment, so live behaviour against upstream Vexa stays unverified until a
probe or an operator runs it. Read every "yes" above as "the route exists with the shape quorum
reads" — the claim a second consumer can check for themselves. Report drift as an issue and this
page gets re-taken.

## Keeping this page true

Re-verify the same way when upstream moves (this page is wrong the moment it is not re-checked,
like the fork-strategy page it mirrors):

```sh
git clone https://github.com/Vexa-ai/vexa && cd vexa
git checkout 6b26f7b92      # pin the snapshot this page verified — without this, every
                            # command below reads whatever main is at that day
git rev-parse HEAD          # confirms 6b26f7b92…
less core/gateway/contracts/api.v1/api.schema.json    # the sealed surface quorum's routes must be in
less core/meetings/routes.v1.json                     # the scope rows (bot, tx)
grep -rn CHAT_PLATFORMS core/meetings/services/meeting-api/src/meeting_api/lifecycle/chat_router.py
grep -rnE '@[a-z_]+\.(post|get|delete|put)\(.*speak' core/meetings/services/meeting-api/src/meeting_api/
# ^ an empty answer here is the speak gap: declared at the edge, not served downstream. The
#   pattern is a route decorator on purpose: a bare `grep speak` also matches speaker,
#   speaker_key and the live-bot guard table in regime.py, so it never comes back empty.
```
