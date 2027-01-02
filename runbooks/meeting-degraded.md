# Runbook: meeting participation degraded while /healthz is green

`GET /healthz` only proves the quorum process is listening. It does not check
Vexa, Discord, the transcription service or the TTS service, so every failure
below leaves it answering `{"ok":true,...}` while people in a meeting lose the
transcript, the chat or the bot's voice. `GET /readyz` is the unauthenticated
first check: it reads the same adapter connectivity probes as
`quorum_adapter_connected` and answers `200 {"ready":true,"disconnected":[]}`
while every configured adapter reports connected, or
`503 {"ready":false,"disconnected":["<adapter>",...]}` naming the ones that do
not — the named adapter picks the section below. Which upstream within that
adapter is failing, and everything else, still shows up on `GET /metrics`.
Quorum watches for some of them itself: every `QUORUM_METRICS_WATCH_S` (30 s,
`0` turns the watcher off) it evaluates eleven of the user-impact expressions
below and logs a `metrics alert: …` warn line when one trips. The others need an
external scraper or a manual read.

## Who is affected

Anyone in a meeting quorum has joined. Hive keeps running, but Spektacular and
the research agents stop hearing the meeting, or the bot stops speaking or
posting. Treat it as user-impacting while a meeting is live.

## Read the signals

Metrics need the same bearer as `/mcp`. On the host that runs quorum, the token
is in the file named by the process's `QUORUM_TOKEN_FILE`:

```sh
curl -fsS -H "Authorization: Bearer $(cat "$QUORUM_TOKEN_FILE")" \
  http://127.0.0.1:8765/metrics | grep -E '^quorum_(adapter_connected|meetings|upstream_requests_total|transcript_segments_dropped_total|companion_requests_rejected_total|companion_vad_dropped_total|http_unauthorized_total|http_client_errors_total|audio_packets_dropped_total|audio_denoiser_fallback_total|say_delivery_failures_total|say_tones_total|discord_voice_rejoins_total|egress_udp_relay_losses_total|egress_tunnel_failures_total|discord_voice_failures_total|companion_watchdog_fires_total|companion_outbox_lines_evicted_total|mcp_requests_rejected_total|chat_lines_total|tool_calls_total|process_start_time_seconds|build_info|sse_clients|sse_events_sent_total|sse_stalled_disconnects_total|http_events_rejected_total|vexa_ws_events_total|vexa_resync_failures_total|scheduled_joins_total|schedules_pending|process_resident_memory_bytes|process_heap_used_bytes|event_loop_lag_seconds)'
```

Use the address from `QUORUM_LISTEN` if it is not the default. Counters reset
when quorum restarts, so compare two reads a minute apart rather than one
absolute value; a restart is itself visible as a jump in
`quorum_process_start_time_seconds` between two reads, and
`quorum_build_info` names the version and contract the process is running.
Logs are JSON lines on stderr; every failed tool call logs
`tool call failed` with `tool` and `error_code`, and with `meeting_id` when the
call names a meeting, so failures can be attributed to one meeting with
several live. A `meeting.join` that fails carries no id in its tool result;
its own `meeting.join failed` line logs the id quorum minted for it. Every
state transition logs `meeting state changed` with `meeting_id`, `platform`
and `state`, so a meeting's whole lifecycle is in the logs without an
`/events` subscriber.

| Signal                                                                            | What people see                                                                                      | Go to                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------- |
| `quorum_http_unauthorized_total` rising                                           | Every token-guarded route refuses its clients while `/healthz` and `/readyz` stay green              | [Auth](#auth)                     |
| `quorum_http_client_errors_total` rising                                          | Clients cannot connect at all: their requests die at the HTTP parser before any route runs           | [HTTP listener](#http-listener)   |
| `quorum_mcp_requests_rejected_total` rising with `quorum_tool_calls_total` flat   | Hive and the agents go quiet: their MCP requests never become tool calls                             | [MCP transport](#mcp-transport)   |
| `quorum_egress_tunnel_failures_total` rising                                      | Every upstream can fail at once: transcript, voice, chat and joins                                   | [Egress proxy](#egress-proxy)     |
| `quorum_adapter_connected{adapter="vexa"} 0`                                      | Meet, Teams and Zoom: no new transcript or chat events                                               | [Vexa](#vexa)                     |
| `quorum_vexa_ws_events_total{event="reconnect"}` rising                           | Meet, Teams and Zoom: the gateway socket is flapping — transcript gaps, a resync on every reopen     | [Vexa](#vexa)                     |
| `quorum_upstream_requests_total{service="vexa",outcome="error"}` rising           | Meet, Teams and Zoom: `meeting.join`, `chat.post`, `say` fail                                        | [Vexa](#vexa)                     |
| `quorum_vexa_resync_failures_total` rising                                        | Meet, Teams and Zoom: a meeting stays `live` after it ended and holds a join slot                    | [Vexa](#vexa)                     |
| `quorum_upstream_requests_total{service="transcribe",outcome="error"}` rising     | Discord and companion: transcription slow or retrying                                                | [Transcription](#transcription)   |
| `quorum_transcript_segments_dropped_total` rising                                 | Discord and companion: speech missing from the transcript                                            | [Transcription](#transcription)   |
| `quorum_companion_requests_rejected_total{route="segments",status!="409"}` rising | Companion in text-segment mode: speech missing from the transcript                                   | [Transcription](#transcription)   |
| `quorum_companion_vad_dropped_total` rising                                       | Companion: transcript empty or missing speech while every other signal is green                      | [Transcription](#transcription)   |
| `quorum_upstream_requests_total{service="tts",outcome="error"}` rising            | Discord and companion: `say` answers `upstream_error`, the bot is silent                             | [TTS](#tts)                       |
| `quorum_say_delivery_failures_total` rising                                       | Discord and companion: the bot's lines are cut short or never heard while the TTS service is healthy | [TTS](#tts)                       |
| `quorum_say_tones_total{outcome="dropped"}` rising                                | The listening chime does not sound, so the bot seems deaf to its name                                | [Listening tone](#listening-tone) |
| `quorum_adapter_connected{adapter="discord"} 0`                                   | Discord tools answer `platform_unavailable`                                                          | [Discord](#discord)               |
| `quorum_chat_lines_total{delivery="unconfirmed"}` rising with `confirmed` flat    | Meet, Teams, Zoom and companion: posted lines may never appear                                       | [Chat delivery](#chat-delivery)   |
| `quorum_companion_outbox_lines_evicted_total` rising                              | Companion: the bot's chat lines are lost for good — the window stopped fetching them                 | [Chat delivery](#chat-delivery)   |
| `quorum_discord_voice_rejoins_total` rising                                       | Discord: the bot is intermittently deaf in a meeting that still looks live                           | [Discord](#discord)               |
| `quorum_egress_udp_relay_losses_total` rising                                     | Discord: the bot is intermittently deaf and mute while the meeting still looks live                  | [Discord](#discord)               |
| `quorum_discord_voice_failures_total` rising                                      | Discord: meetings end `failed` with reason `audio_connection_lost`                                   | [Discord](#discord)               |
| `quorum_companion_watchdog_fires_total` rising                                    | Companion: meetings end `failed`/`companion_lost` because the window stopped fetching                | [Meetings](#meetings)             |
| `quorum_audio_packets_dropped_total` rising                                       | Discord: speech missing while the transcribe service is healthy                                      | [Discord](#discord)               |
| `quorum_audio_denoiser_fallback_total` rising                                     | Discord: noisy or invented segments while every service is healthy                                   | [Discord](#discord)               |
| `quorum_sse_clients` 0 or flat while meetings are live                            | Meetings transcribe fine but hive and Spektacular hear nothing                                       | [Event delivery](#event-delivery) |
| `quorum_sse_stalled_disconnects_total` rising                                     | Meetings transcribe fine but a consumer stopped reading: quorum dropped its stream                   | [Event delivery](#event-delivery) |
| `quorum_http_events_rejected_total` rising while `quorum_sse_clients` stays 0     | An events consumer is failing to subscribe: every attempt is answered, none opens a stream           | [Event delivery](#event-delivery) |
| `quorum_tool_calls_total{outcome="error"}` rising with none of the above          | Tool calls fail for a reason quorum itself returns                                                   | [Tool errors](#tool-errors)       |
| `quorum_meetings{state="failed"}` above 0                                         | Meetings failing: joins or live meetings dying while the adapters look healthy                       | [Meetings](#meetings)             |
| `quorum_scheduled_joins_total{outcome="failed"}` rising                           | A scheduled join failed at fire time: the meeting started without the bot                            | [Meetings](#meetings)             |
| `quorum_meetings{state="live"}` 0 while a meeting should be running               | No meeting is live: either nothing was joined or it already ended                                    | [Meetings](#meetings)             |
| `quorum_event_loop_lag_seconds` staying high, or memory only growing              | Discord and companion: audio drops, rejoins and transcribe errors while the services are healthy     | [Resources](#resources)           |
| `quorum_process_start_time_seconds` jumping between two reads                     | Quorum restarted; every counter above reset to zero with it                                          | the process supervisor's logs     |

Every adapter series — `vexa`, `discord` and `companion` alike — exists only
when that adapter is configured; a missing series is a configuration question,
not an outage. `quorum_adapter_connected{adapter="companion"}` exists when
`QUORUM_TRANSCRIBE_URL` is set or `QUORUM_COMPANION_TEXT_SEGMENTS` is on, and
is then 1; a deployment without the companion exports no companion series at
all. The series never reflects the transcription service's health; for the
companion use the `transcribe` and `tts` counters instead, or, in text-segment
mode, the step in [Transcription](#transcription).

These expressions are the user-impact alerts. Quorum evaluates the first group
itself every `QUORUM_METRICS_WATCH_S` (30 s by default, `0` turns the watcher
off): it renders the same text `/metrics` serves, keeps a five-minute window
of snapshots (the window grows to the watch interval when that is longer), and
logs a `metrics alert: …` warn line when one trips and a
`metrics alert cleared: …` info line when it ends, each naming the section of
this runbook to open.

Quorum does **not** evaluate the second group, so no `metrics alert:` line is
logged for failed meetings, Vexa socket events, VAD drops, chat delivery,
dropped listening tones, dropped stalled consumers or a restart: watch those from an external scraper or compare two reads of
`/metrics`. (The companion adapter logs its own warn line for VAD drops,
described under [Transcription](#transcription), `chat.post` logs its own
for a confirm that missed, described under [Chat delivery](#chat-delivery), and
each adapter logs its own for a dropped tone, described under
[Listening tone](#listening-tone).)
The restart expression is left out on
purpose: a freshly started process is young by definition, so in process it
would warn on every deploy instead of reporting the exit that preceded it,
and the process supervisor already sees the restart — read
`quorum_process_start_time_seconds` between two scrapes for that one. The
tick after boot only records a baseline, so an adapter still logging in is
not flagged. An external scraper is still welcome to pull `/metrics`;
nothing is pushed anywhere.

```promql
# evaluated by quorum
quorum_adapter_connected == 0
sum by (service) (rate(quorum_upstream_requests_total{outcome="error"}[5m]))
  / sum by (service) (rate(quorum_upstream_requests_total[5m])) > 0.2
sum by (adapter) (increase(quorum_transcript_segments_dropped_total[5m])) > 0
sum by (reason) (increase(quorum_say_delivery_failures_total[5m])) > 0
sum(increase(quorum_discord_voice_rejoins_total[5m])) > 0
sum by (reason) (increase(quorum_egress_udp_relay_losses_total[5m])) > 0
increase(quorum_egress_tunnel_failures_total[5m]) > 0
increase(quorum_audio_packets_dropped_total[5m]) > 0
increase(quorum_scheduled_joins_total{outcome="failed"}[5m]) > 0
increase(quorum_vexa_resync_failures_total[5m]) > 0
increase(quorum_companion_outbox_lines_evicted_total[5m]) > 0

# external scraper only
time() - quorum_process_start_time_seconds < 120
sum(quorum_meetings{state="failed"}) > 0
increase(quorum_sse_stalled_disconnects_total[5m]) > 0
sum by (event) (increase(quorum_vexa_ws_events_total[5m])) > 0
sum by (channel) (increase(quorum_companion_vad_dropped_total[1m])) > 10
sum by (platform) (increase(quorum_chat_lines_total{delivery="unconfirmed"}[5m])) > 0
  unless sum by (platform) (increase(quorum_chat_lines_total{delivery="confirmed"}[5m])) > 0
sum by (platform) (increase(quorum_say_tones_total{outcome="dropped"}[5m])) > 0
```

The upstream error ratio counts every retry, so it can rise while each segment
still succeeds on a later try. A rising `quorum_transcript_segments_dropped_total`
is speech that is actually lost, and so is a rising
`quorum_audio_packets_dropped_total`: speech that never even reached
transcription. A rising `quorum_discord_voice_rejoins_total`
is intermittent deafness in Discord: each count is one voice connection that
died silently and was recovered by the watchdog, so a meeting that looks live
lost its audio for up to the watchdog window. A rising
`quorum_egress_udp_relay_losses_total` is the same symptom with a different
cause: the egress proxy dropping Discord voice's UDP associations (or failing
to replace them), each loss re-armed on a backoff while the connection stays
Ready — see [Discord](#discord). When the rejoin cannot recover
the connection the meeting ends `failed` with reason `audio_connection_lost`
instead, counted in `quorum_discord_voice_failures_total`. The restart alert
fires for any process that started within the last two minutes, so a fresh
deploy trips it too; check stderr around the
`quorum listening` line and whatever the host's process supervisor recorded
for the exit that preceded it — the crash-restarting class in issue #145
looks, from the counters alone, like a quiet minute.
The VAD-drop threshold sits just above the warn quorum
itself logs (10 utterances a minute on one channel; the alert needs an 11th):
noise bursts stay under it, a gate tuned above the speaker's level does not.

## Which cluster

The host in `QUORUM_VEXA_URL` says which deployment to look at.
`https://meetings-gw.hivecommons.dev` (with `stt-gw` and `tts-gw` for
transcription and TTS) is the central service on LKE, kubectl context `hive-ci`
([deploy/lke](../deploy/lke/README.md)). A quorum pointed at the in-cluster
`meetings` Services of hive-oke uses context `hive-oke`
([deploy/hive-oke](../deploy/hive-oke/README.md)). The `hive-ci` commands for the
gateway become `hive-oke` ones there.

A certificate error on any of the three public hosts is
[certificate-renewal.md](certificate-renewal.md).

## Rolling back the meetings service

For a fault that started with a change under `deploy/`. `helm rollback` alone
reverts only the Vexa chart: the transcription, TTS, search, ingress and
retention manifests are applied by `install.sh` and stay as they are. Each GPU
or CPU tier that changes restarts, so speech is lost while it loads.

1. Branch from current `main` and `git revert` the bad commit, which keeps every
   other fix in place.
2. Check out hivecommons/vexa at the `quorum.vexaCommit` that
   `deploy/base/values.yaml` now names.
3. Reinstall and verify (for hive-oke use `deploy/hive-oke/install.sh` and
   `KUBE_CONTEXT=hive-oke`):
   ```sh
   KUBE_CONTEXT=hive-ci VEXA_CHART=/path/to/vexa/deploy/helm/charts/vexa deploy/lke/install.sh
   KUBE_CONTEXT=hive-ci bash deploy/base/smoke.sh
   ```
4. Merge the revert by PR, or the next `install.sh` applies the bad change again.

Two things do not roll back. The database schema is migrated forward only (see
the [hive-oke rollback notes](../deploy/hive-oke/README.md#rollback)), and
`kubectl apply` does not delete an object the bad change added: delete it by hand.

## Egress proxy

Only with `QUORUM_EGRESS_PROXY` set. Log: `egress proxy tunnel failed`, one per
TCP tunnel the proxy refused or failed to open, fetch and websocket alike
(Discord gateway and voice, Vexa `/ws`). It carries `target` (`host:port`) and
the proxy's reason in `error`. Each is counted in
`quorum_egress_tunnel_failures_total`, which the `metrics alert: egress proxy
tunnel failures` line fires on. The proxy is shared by every outbound
connection, so the `transcribe`, `tts` and `vexa` error ratios can fire together
with it, and their errors only say `unreachable or timed out`: fix the proxy's
allowlist, the proxy itself or `NO_PROXY` before looking at those services. The
`target` tells which destination was refused.

## Meetings

Logs: `meeting state changed` (one per transition, with `meeting_id`,
`platform`, `state` and `reason`), `scheduled join fired` / `scheduled join
failed` / `scheduled join crashed` (one per scheduled join at its fire time,
with the `schedule` id and, when it failed, the error `code`), `meeting
retention sweep` (debug, with how many terminal meetings were forgotten).

`quorum_meetings` is the only signal about the meetings themselves: the
adapter gauges and the counters above can all be healthy while every meeting
fails at `joining` or `lobby`. Read it with two reads a minute apart — it is
computed at scrape time from what quorum tracks in memory, and it starts at
zero after a restart.

1. `quorum_meetings{state="failed"}` names the platform in its label; the
   `reason` on the failed meeting's `meeting state changed` line (or the
   matching `meeting.join failed` line) says why. `join_error`,
   `audio_connection_lost`, `companion_lost` and `lobby_timeout` point back at
   the sections above for that platform; failures across platforms at once point at
   quorum itself.
2. Meetings stuck in `joining` or `lobby` for longer than the join should
   take are meetings nobody admitted or the platform never confirmed: the
   `reason` field on their last `meeting state changed` line says which.
3. `quorum_meetings{state="live"} 0` while a meeting should be running is
   not always an outage — the meeting may have ended and been forgotten
   after `QUORUM_MEETING_RETENTION_S`. Check the meeting's last
   `meeting state changed` line before treating it as one.
4. A quiet quorum (`live` at 0, nothing failing) simply has no meetings:
   nothing is wrong with the service.
5. A companion meeting the staleness watchdog failed (reason
   `companion_lost`, counted in `quorum_companion_watchdog_fires_total`)
   lost its window, not the meeting: the person's companion app or browser
   tab stopped fetching `/companion/outbox` for `QUORUM_COMPANION_WATCHDOG_S`
   (twice that when it never fetched after the join), so nobody was hearing
   the transcript or the replies any more and the meeting ended instead of
   pretending to be live. The meeting itself ran on without the bot; a new
   `meeting.join` on the companion platform re-attaches once the person's
   window is fetching again.
6. A scheduled join that fails at fire time creates no meeting, so
   `quorum_meetings` never moves for it: the meeting starts without the bot
   while every other signal stays green. Each outcome is counted in
   `quorum_scheduled_joins_total{outcome="fired"|"failed"}` (both series are
   seeded at 0 the first time a schedule is armed, and quorum watches the
   `failed` one itself), and the warn/error lines above name the schedule
   and the error code — arguments that no longer validate, the platform
   refusing the join, the process being at `QUORUM_MAX_MEETINGS`
   (`rate_limited`) or `fire` crashing. Schedules live in memory only, so a
   restart drops them (`scheduled joins dropped at shutdown` names the ones
   lost): `quorum_schedules_pending` reads the scheduler at scrape time, and
   an abrupt drop to 0 across a restart means the caller has not re-armed
   what it still needs.

## Auth

Logs: `unauthorized request` (at most one line a minute while it continues).

Every route except `/healthz` and `/readyz` needs the bearer token from the
file named by `QUORUM_TOKEN_FILE`; neither of the two ever tests it, so a
tokenless `/readyz` 200 is not evidence the token matches, and a supervisor's
readiness probe keeps answering through a token incident. A rising
`quorum_http_unauthorized_total` means the token
quorum holds no longer matches the one a client presents — rotated, revoked or
miswritten — so quorum refuses that client on every route. An all-401 quorum
otherwise looks idle: no tool calls, no companion rejections, no upstream
requests, and every other signal in this runbook reads flat.

1. A scrape or `curl` that itself answers 401 means the token the operator
   reads from `$QUORUM_TOKEN_FILE` differs from the one quorum holds; the
   stderr warn line is then the only signal. Compare the file's contents on
   both sides: the one the quorum process was started with, and the one the
   client (hive, a companion) presents.
2. Hive generates this token once per boot and writes the file; a mismatch
   that survives a quorum restart is a hive-side change, so fix it there.
3. Quorum reads the file once, at start, so after fixing the file restart
   quorum (hive supervises and restarts it).

## HTTP listener

Logs: `http client error` (at most one line a minute while it continues),
with the parser error code and the remote address family, never any request
bytes.

These connections never became requests: the HTTP parser refused them before
any route — the bearer check included — ran, so every other signal in this
runbook reads flat and quorum itself stays healthy. The client sees its
connection answered with a raw `400 Bad Request` and closed. `quorum_http_client_errors_total`
counts them from process start (it needs no adapter), and the `code` field
names the parser's verdict:

- `HPE_INVALID_METHOD` or similar parse codes — the bytes are not HTTP at all.
  The realistic cause off loopback is a TLS-terminating reverse proxy
  (the deployment quorum's off-loopback warning asks for) misconfigured to
  forward TLS bytes instead of terminating them; on loopback it is a client
  or scanner speaking the wrong protocol to the port.
- `HPE_HEADER_OVERFLOW` — more headers than the parser takes, usually a client
  or proxy forwarding an unbounded header set.

1. `curl -fsS http://127.0.0.1:8765/healthz` (the address from `QUORUM_LISTEN`)
   on the host itself: it answers, so the process is fine and the bytes
   arriving at the port are not HTTP.
2. Check what sits in front of the port. A proxy must terminate TLS itself and
   forward cleartext HTTP to quorum's listener; quorum never terminates TLS.
   The `remote` family in the warn line tells whether the garbage arrives from
   the proxy's connection or something else on the network.
3. A client that sees its requests fail while this counter stays flat is
   failing somewhere else — its own TLS, or reaching the wrong port — since
   quorum counts every connection the parser refuses.

## MCP transport

Logs: `mcp request rejected` (at most one line a minute while it continues),
with the method and status, never any body content.

These requests passed the bearer check but were refused at the `/mcp`
transport layer before they could become tool calls, so every other signal
reads flat: no tool call counter moves and `quorum_tool_calls_total` with
`outcome="error"` does not rise, because the request never reached a tool. The
status names the refusal:

- `405` — the request was not a POST. A proxy in front of the port rewriting
  the method does this; quorum serves stateless MCP, POST only.
- `413` — the body was past `QUORUM_MAX_BODY_BYTES` (1 MiB by default).
- `400` — the body was not parseable JSON: a broken client serializer, or the
  same proxy mangling the body.

1. A rising `quorum_mcp_requests_rejected_total` with flat
   `quorum_tool_calls_total` means the MCP client — hive, Spektacular or a
   research agent — or an intermediary in front of the port is sending
   requests quorum cannot parse. Check the client version and any proxy in
   front of the port.
2. The client sees the refusal inline (a JSON-RPC error with code `-32000`
   for a 405, `-32700` for a 400 or 413), so its own logs name the same
   moment; quorum's warn line is what tells the two apart from an idle
   client.

## Vexa

Logs: `vexa ws closed`, `vexa ws error`, `vexa ws error frame`, `vexa ws: no
pong, reconnecting`, `vexa ws: no API key, retrying`, `vexa: resync failed`,
`vexa: feed resync applied` (debug, with `meeting_id`, the success
counterpart of the resync-failed warn). The error frames come from the
gateway itself and carry the `meeting_id` and Vexa `native_id` they could be
routed to.

1. Quorum reconnects the websocket on its own with jittered backoff up to
   `QUORUM_VEXA_WS_BACKOFF_MAX_MS` (30 s). A gauge that is 0 for longer than
   that is not a blip. A socket that flaps faster than the scrape interval
   leaves `quorum_adapter_connected{adapter="vexa"}` reading 1 on almost every
   scrape; `quorum_vexa_ws_events_total{event="reconnect"}` counts every
   re-open after a drop (a first open after the socket's deliberate idle
   close is not one), so it is the signal for that case (`pong_timeout`,
   `error` and `dropped_frame` count the other socket events, each where it
   is logged).
2. `vexa ws: no API key, retrying` means the file at `QUORUM_VEXA_API_KEY_FILE`
   is missing or empty. Hive writes it from its keystore; fix it there. Quorum
   reads the file on use, so no restart is needed.
3. Check the shared service in namespace `meetings`, on the cluster this
   quorum points at ([Which cluster](#which-cluster)):
   ```sh
   kubectl --context hive-ci -n meetings get pods
   KUBE_CONTEXT=hive-ci bash deploy/base/smoke.sh
   ```
   `smoke.sh` checks the gateway, `/ws`, chat and speak routes with the tenant
   key and cleans up after itself. Fix what it reports in the Vexa deployment,
   or [roll the meetings service back](#rolling-back-the-meetings-service).
4. Running bots survive a quorum restart: a restarted quorum asked to join the
   same meeting adopts the bot. Restarting quorum is safe if the websocket will
   not come back, but it will not fix a gateway that is down.
5. On every reconnect quorum re-reads each live meeting's bot over REST to
   catch what changed while the feed was down. `vexa: resync failed` (one
   retry, `QUORUM_VEXA_RESYNC_RETRY_MS` later) means the gateway answered the
   websocket but not that REST read, and the meeting named in the line keeps
   its old state: nothing re-reads it while the socket stays up, so only
   another reconnect whose resync succeeds corrects it — the debug line
   `vexa: feed resync applied` (at `QUORUM_LOG_LEVEL=debug`) confirms the
   read completed, applying the row's status when one was found, and names
   the meeting it re-read. Each give-up counts once in
   `quorum_vexa_resync_failures_total` (exported at 0 when
   `QUORUM_VEXA_URL` is set), and quorum logs a `metrics alert: vexa
reconnect resyncs failed` line for it. A meeting stuck `live` long after
   it ended points at the gateway, not at the meeting, and it is never swept,
   so it holds one of `QUORUM_MAX_MEETINGS` until something ends it: check
   the gateway as in step 3, then call `meeting.leave` on the meeting the warn
   line names if it has really ended.

## Transcription

Logs: `discord: transcription failed; segment dropped`,
`companion: transcription failed; segment dropped`,
`companion: VAD noise gate dropped many utterances; speech may be missing from the transcript`,
`transcript buffer overflow: oldest history dropped`. All carry `meeting_id`.

Each segment is retried up to `QUORUM_TRANSCRIBE_MAX_ATTEMPTS` (4) on 429, 5xx
or no answer before it is dropped and counted in
`quorum_transcript_segments_dropped_total`, so a dropped segment means the
service was unavailable for several seconds. Speech in that window is lost; it is not
replayed later. The exception is an error saying the service answered
`without a transcript`: a 2xx answer with no `text` string is dropped at once,
without a retry, so check that `QUORUM_TRANSCRIBE_URL` points at the
transcription service and not at a proxy page or another API.

1. The realtime tier is Service `vexa-transcription:8000`. Which Deployment it
   selects depends on [the cluster](#which-cluster): `vexa-transcription-rt-gpu`
   on LKE, `vexa-transcription-rt` (2 CPU replicas) on hive-oke.
   ```sh
   # LKE
   kubectl --context hive-ci -n meetings get pods -l app.kubernetes.io/name=vexa-transcription-rt-gpu
   # hive-oke
   kubectl --context hive-oke -n meetings get pods -l app.kubernetes.io/name=vexa-transcription-rt
   ```
   On hive-oke, restarts with probe failures point at CPU saturation: a busy
   worker answers `/health` late (the deployment README explains the 5 s probe
   timeout).
2. 401 or 403 answers mean the token in `QUORUM_TRANSCRIBE_TOKEN_FILE` no
   longer matches the service; quorum reads the file on use.
3. Long `stt_ms` in the `companion: segment timing` lines with no errors is
   slowness, not an outage: check the replicas' CPU before anything else.
4. With `QUORUM_COMPANION_TEXT_SEGMENTS` on, a companion that transcribes on
   the person's own computer POSTs text to `/companion/segments`, so none of
   the signals above move for it: its audio is never sent upstream and nothing
   is counted as dropped. Each accepted segment logs `companion: text segment`.
   A segment quorum refuses logs nothing; it is counted in
   `quorum_companion_requests_rejected_total{route="segments"}`. A `400` or
   `413` there is a companion sending segments quorum cannot store (a version
   mismatch, or text over `QUORUM_COMPANION_MAX_CHUNK_BYTES`), and that speech
   is lost; a few `409`s are seq gaps the companion resyncs on its own. A
   companion transcript that stops while no `companion: text segment` line
   appears and that counter is flat is a problem on the person's computer:
   follow the companion's
   [capture runbook](https://github.com/hivecommons/quorum-companion/blob/main/runbooks/capture-not-streaming.md).
   If `QUORUM_TRANSCRIBE_URL` is unset, a companion that sends only PCM to
   `/companion/audio` is not transcribed at all, so its meeting has no
   transcript while the gauge reads 1. That audio only drives barge-in, and
   quorum logs it once, at debug level:
   `companion: no transcriber; audio utterances are not transcribed`.
5. A companion transcript that is empty or missing speech while
   `quorum_adapter_connected{adapter="companion"}` is 1, chunks answer 200 and
   `quorum_upstream_requests_total{service="transcribe"}` stays healthy is the
   energy VAD eating the speech, not the service: each utterance whose speech
   never reaches `QUORUM_COMPANION_MIN_SPEECH_MS` is discarded as noise before
   transcription, counted per channel in `quorum_companion_vad_dropped_total`
   and logged at debug (`companion: utterance dropped by the VAD noise gate`,
   with its speech and duration ms). Noise bursts are normal — the gate is doing
   its job on them — so only a rate means missing speech: quorum summarizes one
   warn a minute at most (`companion: VAD noise gate dropped many utterances; speech may be missing from the transcript`)
   once a channel drops 10 utterances in a window. A sustained rise with healthy
   transcription means the gate, not the service, is eating speech: lower
   `QUORUM_COMPANION_VAD_THRESHOLD` (500 by default, on the int16 RMS scale) or
   look at the person's mic setup — a quiet speaker, low mic gain or an
   aggressive host-side noise gate on their computer drops whole utterances,
   potentially a whole meeting's speech, while every exported signal stays
   green. This is pre-transcription loss, upstream of both the retries above
   and the buffer eviction below: nothing is counted in
   `quorum_transcript_segments_dropped_total`.
6. A meeting longer than `QUORUM_TRANSCRIPT_BUFFER` (2000) final segments
   evicts the oldest segments from its bounded buffer: the speech was
   transcribed, but a consumer that reads late, reconnects with an old
   `after_seq` cursor, or reads a long meeting from the start sees a
   truncated history that looks like a quiet meeting. The eviction is not
   silent: quorum logs `transcript buffer overflow: oldest history dropped`
   once per overflowing buffer per overflow episode (not per segment), with
   the meeting id, which buffer overflowed (`segments` for `transcript.read`,
   `replay` for the SSE replay list), the seq the drop started from, the
   buffer size, and `transcript.read` answering `truncated:true` while the
   caller's `after_seq` asks for evicted history. Nothing is counted in
   `quorum_transcript_segments_dropped_total`: that counter is speech lost
   before transcription, this is transcribed speech quorum no longer holds.
   When agents need the whole meeting, raise `QUORUM_TRANSCRIPT_BUFFER`
   (quorum reads it at start, so restart it).

## TTS

Logs: `discord: a sentence could not be synthesized; skipped`,
`discord: speech playback failed`, `discord: speech playback stalled; clip
dropped` (a clip whose player neither finished nor errored — the safety timer
cut it). All carry `meeting_id`; the first two also carry the error in `error`,
so a failure names its meeting when several are live.

1. The service is `vexa-tts:8880`. It selects `vexa-tts-gpu` on LKE and
   `vexa-tts` on hive-oke ([Which cluster](#which-cluster)):
   ```sh
   # LKE
   kubectl --context hive-ci -n meetings get pods -l app.kubernetes.io/name=vexa-tts-gpu
   # hive-oke
   kubectl --context hive-oke -n meetings get pods -l app.kubernetes.io/name=vexa-tts
   ```
   `smoke.sh` also makes a direct TTS call with the token and without it.
2. A `say` that fails is not spoken, so hive's spoken-else-chat fallback posts
   the line in the meeting chat instead; tell the people in the meeting the bot
   will type rather than speak until TTS is back.
3. `quorum_say_delivery_failures_total` rising while
   `quorum_upstream_requests_total{service="tts"}` stays healthy is a delivery
   problem, not a TTS outage: `synthesize_skip` counts a sentence skipped
   because its synthesis failed (a `say` in streaming mode answers `ok` even
   then), and `playback_error` counts a speech clip the audio player could not
   play or never finished — a stall the playback safety timer cuts, logged as
   `discord: speech playback stalled; clip dropped` — which drops the rest of
   its line (a stalled listening tone is not this counter; it shows as a
   `quorum_say_tones_total{outcome="dropped"}` rise); on the companion
   `playback_error` also counts a `confirm:false` line that failed after `say`
   answered `queued` (reported `failed`, never fetched or never reported
   played). The bot's lines are cut short while the
   TTS service answers fine, so look at the player and the voice connection
   (see [Discord](#discord)), not at the TTS deployment.

## Discord

Logs: `discord login failed; Discord tools answer platform_unavailable`,
`discord disabled`, `discord: cannot join voice channel`,
`discord: gateway connection lost`, `discord: gateway reconnecting`,
`discord: gateway connection resumed`, `discord: gateway error`,
`discord: gateway down past the grace period; reporting disconnected`,
`discord: gateway connection re-established`,
`discord: voice connection stalled; rejoining the channel`,
`discord: voice connection error` (its `error` field has the cause, such as a
voice server or an egress proxy refusing the connection),
`discord: egress UDP relay re-armed` (info, one per recovery, with the delay),
`discord: meeting failed, the audio connection was lost`,
`discord: dropping undecodable packets; speech is being lost` (at most one line
per speaker per minute), `discord: RNNoise failed; this stream falls back to
the energy gate`.

1. The `error` field of a failed login names the cause. A refused token is the
   one in `QUORUM_DISCORD_TOKEN_FILE` (revoked, rotated, or the file is empty).
   A connection error such as `connect ECONNREFUSED` is the network or the
   egress proxy between quorum and Discord, not the token. Discord login only
   happens at start, so after fixing either one restart quorum (hive supervises
   and restarts it).
2. `cannot join voice channel` for one guild while others work is a permission
   on that channel, not an outage.
3. Missing typed `chat` events with voice working is the MessageContent intent
   (see [docs/contract.md](../docs/contract.md#process-model)), not a failure.
4. A meeting whose voice connection died silently (transcript frozen, meeting
   still `live`, no other log line) is caught by the watchdog after
   `QUORUM_DISCORD_AUDIO_WATCHDOG_S` (90 s): quorum logs
   `voice connection stalled; rejoining the channel`, rejoins the channel once
   and logs `voice connection re-established after the watchdog rejoin` when
   reception is back. If the rejoin fails or the connection dies again, the
   meeting moves to `failed` with reason `audio_connection_lost` - a state
   event hive can surface and re-invite from. A quiet room is never flagged:
   only a connection that is not `Ready` for the whole window counts. Every
   rejoin is counted in `quorum_discord_voice_rejoins_total` and every
   audio-loss failure in `quorum_discord_voice_failures_total`, so a meeting
   that keeps flapping shows as a rising rejoin counter rather than only these
   log lines; the gateway gauge stays 1 throughout, because the bot's Discord
   login is unaffected by a voice stall.
5. With `QUORUM_EGRESS_PROXY` pointing at a socks5:// proxy, Discord voice's
   audio rides a UDP association through that proxy. When the proxy drops the
   association mid-meeting the connection stays Ready, so the watchdog in step
   4 cannot see it either: quorum re-arms the connection itself, on a backoff
   that grows with each loss in a row (five losses are re-armed; a sixth in a
   row destroys the connection and the meeting ends `failed` with reason
   `audio_connection_lost` instead), and each loss is
   counted in `quorum_egress_udp_relay_losses_total` — `lost` for a dropped
   association, `setup_failed` for a replacement that never came up. Each
   re-arm logs `egress UDP relay re-armed` at info with its delay. A relay that
   held for a minute starts a new row, so a proxy that drops the association
   every few minutes rises here meeting after meeting while every other Discord
   signal stays flat — the bot is intermittently deaf and mute in a meeting
   that still looks live. That is the proxy, not Discord: follow
   [Egress proxy](#egress-proxy).
6. The bot silent in every guild at once - no voice state updates, no
   messages, no interactions, meetings frozen - with
   `quorum_adapter_connected{adapter="discord"}` at 0 is a lost gateway
   connection (a network partition, an invalidated session) that outlived
   discord.js's own reconnect. Quorum logs `gateway connection lost` with the
   close code the moment it happens and, once `QUORUM_DISCORD_GATEWAY_GRACE_S`
   (30 s by default) has passed without a resume, `gateway down past the grace
period; reporting disconnected`. Nothing in quorum can fix the connection:
   discord.js keeps retrying on its own and logs
   `gateway connection re-established` when it is back, which also returns the
   gauge to 1. While it is down, Discord tools answer `platform_unavailable`.
   A gauge that flaps 1-0-1 within the grace window is a brief disconnect that
   recovered on its own; a sustained 0 with repeated `gateway connection lost`
   lines points at the network path or the bot token rather than quorum.
7. `quorum_audio_packets_dropped_total` counts Opus packets quorum could not
   decode — each 20 ms of a speaker's speech lost before transcription is ever
   attempted, so it rises while
   `quorum_upstream_requests_total{service="transcribe"}` stays flat and every
   other signal is green. A few packets on a flaky connection cost a syllable;
   a counter that keeps rising through a live meeting means that meeting's
   transcript is quietly missing stretches of speech, and quorum warns once per
   speaker per minute while it continues (each single drop is logged at debug
   only). Nothing to fix on quorum's side: the loss is on the receive path
   between Discord and the bot. If the connection died outright, the watchdog
   in step 4 takes over instead.
8. `quorum_audio_denoiser_fallback_total` counts speaker streams whose RNNoise
   denoiser failed and now run on the energy gate alone. The audio keeps
   flowing, but the gate cannot carry a noisy room, so room noise reaches
   transcription: the transcript gains false or garbled segments while every
   signal is green. The warn line names the failure; a stream that falls back
   needs no immediate action, but a speaker who keeps appearing there needs a
   quieter capture (a headset, a closer mic). The same fallback for every
   stream at once is a load failure, which logs
   `discord: RNNoise failed to load` once at start and is not counted here.

## Chat delivery

Logs: `chat line not confirmed by the platform` (at most one line a minute per
platform, with `meeting_id` and `platform`), `chat delivery could not be read`
(with `meeting_id`), `companion: chat outbox full; evicting oldest lines` (at
most one line a minute while evictions continue, with the seqs evicted since
the previous warn).

`quorum_chat_lines_total` counts the lines `chat.post` handed to a platform by
verdict. A line posted without `confirm: true` is never checked and always
counts as `unconfirmed`, so the counter and its alert expression only mean
something for a client that posts with `confirm: true`; for any other, a rise
says nothing about delivery. A send the platform reports as failed is not in
this counter: it is a tool error (see [Tool errors](#tool-errors)).

1. Meet, Teams and Zoom: the bot did not report the line posted within
   `QUORUM_CHAT_CONFIRM_TIMEOUT_MS`, or Vexa gave no way to read the verdict (no
   request id, or no delivery route). Ask someone in the meeting whether the
   lines appear. `chat delivery could not be read` carries the read's error;
   check Vexa as in [Vexa](#vexa).
2. Companion: the companion window did not fetch the line from
   `/companion/outbox` within the same timeout, so it stopped polling or lost
   its connection. Check the app on the person's computer and
   `quorum_companion_requests_rejected_total{route="outbox"}`.
3. Companion: lines lost for good, not late.
   `quorum_companion_outbox_lines_evicted_total` counts every line dropped
   from an outbox that had reached `QUORUM_COMPANION_OUTBOX_MAX` (200 by
   default) because the window was not fetching them: the person stopped
   seeing the bot's messages while the meeting stayed live. For a client that
   posts without `confirm: true` this is the only delivery signal — its lines
   are never checked, so a rise in `unconfirmed` says nothing about them — and
   the outbox rejection counter in step 2 stays flat, because a window that is
   not fetching makes no request to refuse. The warn line above names the seqs
   evicted since the previous warn; a window that resumes polling sees the gap
   from the outbox response's `first_seq`, and the lines themselves are gone.
   Quorum watches this counter itself, so a
   `metrics alert: companion outbox lines evicted` line is logged when it
   rises. The fix is the person's app or its connection, as in step 2: quorum
   kept every line it was asked to keep.

## Listening tone

Logs: `companion: listening tone not played` (at most one line a minute per
meeting, with `meeting_id`, `reason` and the `dropped` count since the last),
`discord: listening tone not played` (with `meeting_id`),
`listening tone not sent` (Vexa). Every `say.tone` call's `tool call` line also
carries `played`.

`say.tone` answers `ok` whether or not the chime sounds.
`quorum_say_tones_total{outcome="dropped"}` counts the chimes quorum tried to
play and could not; `platform` names the adapter. A `played:false` for a
deliberate skip (a line is being said, a tone is already on its way, the bot has
no voice) is in neither outcome.

1. Companion, `the companion is not fetching its outbox`: the app has not
   polled `/companion/outbox` within `QUORUM_COMPANION_CONNECTED_MS`. Check it
   on the person's computer and
   `quorum_companion_requests_rejected_total{route="outbox"}`.
2. Companion, `not fetched within QUORUM_COMPANION_TONE_TTL_MS`: the app polls
   more slowly than the tone lives, or stopped right after the call. A
   `say.tone` that answered `played:true` ends up here. It is counted at the
   next `say.tone` or outbox fetch, or when the meeting ends.
3. Discord: the player could not play the clip; `error` says why (a stall reads
   `the player did not finish the clip`, cut by the playback safety timer). Look
   at the voice connection ([Discord](#discord)). A player error also counts in
   `quorum_say_delivery_failures_total{reason="playback_error"}`; a stalled
   tone does not — it is a tone drop only.
4. Vexa: the speak request failed; `error` carries the answer (a bot that was
   not admitted refuses it). Check [Vexa](#vexa). A bot that accepts the request
   and drops the tone because its audio is busy is not visible to quorum.

## Event delivery

Logs: `sse client connected`, `sse client disconnected` (info, one line per
consumer; a stream quorum ends itself because the meeting was removed logs no
disconnect line), `sse client stalled` (warn, once per stall),
`sse client dropped after stall` (info, once per drop) and
`sse subscription rejected` (warn, one line a minute at most
while refusals continue, with the method and status).

Hive consumes the meeting through `GET /events`. Every other signal in this
runbook is about joining, transcribing and speaking; the signals here are about
delivery to the consumer. A meeting that transcribes fine on quorum's side but
that hive and Spektacular stop hearing is an event-delivery problem, and
without them it is invisible: a consumer that stalls with its socket still
open looks exactly like a healthy one, because quorum keeps writing events and
heartbeats into a socket no one reads. Quorum bounds that: a stream whose
socket stays full past `QUORUM_SSE_STALL_DEADLINE_MS` (30 s, `0` off) is
dropped, not buffered without end.

1. `quorum_sse_clients{scope="meeting"}` counts streams for one meeting
   (`?meeting_id=`), `{scope="all"}` the shared stream of every meeting. Hive
   holds one `meeting` stream per meeting it follows. `0` while meetings are
   live means no consumer is attached at all (both scopes are exported at `0`
   from start, so this is a reading, not a missing series) — a hive-side
   misconfiguration or a hive that never subscribed, not a quorum outage; `quorum_tool_calls_total`
   still moves in that state, because hive talks MCP over `/mcp`.
2. `quorum_sse_events_sent_total` counts events quorum wrote, not events a
   consumer read, so it cannot expose a half-dead consumer: quorum cannot see
   through that connection, it just fills the socket buffer and the counter keeps
   rising. Rising with the gauge at `1` only shows quorum is producing and
   writing events; a stalled consumer is found on its side (it logs no events),
   by `sse client stalled` / `sse client dropped after stall` lines, or by
   `sse client disconnected` lines when the socket finally breaks. Flat
   while the gauge is above `0` and a meeting transcribes (the transcript
   signals above are healthy) means events are not reaching the stream at all:
   a quorum-side break, not the consumer. Restarting the consumer is safe — it
   reconnects with `after_seq` and replays what it missed, as far back as the
   bounded replay buffer holds (see `QUORUM_TRANSCRIPT_BUFFER`).
3. A flapping consumer shows as repeated `sse client connected` /
   `sse client disconnected` pairs in stderr. Fix the consumer side (its
   supervision, its token, its reconnect loop); nothing in quorum keeps a
   client connected.
4. A consumer that stops reading while its socket stays open (a frozen or
   paused process, a network path that delivers no reads and no close) logs
   one `sse client stalled` warn when the first write the socket cannot take
   lands and — if the stream has not drained by
   `QUORUM_SSE_STALL_DEADLINE_MS` — one `sse client dropped after stall` info
   when quorum drops it, counted in `quorum_sse_stalled_disconnects_total`
   with `quorum_sse_clients` back at its scope's value (the counter reads `0`
   from start). A single warn with no drop is a slow consumer that caught up, or
   a meeting removed while its stream was stalled: quorum closes that stream at
   the same deadline without the drop line or count. A rising counter with repeated
   warn/drop pairs is a consumer that stalls on every reconnect — fix its
   side. The drop is safe for the consumer: it reconnects with `after_seq`
   and replays what it missed, the same path as any lost stream.
5. `quorum_http_events_rejected_total` counts subscriptions quorum refused
   before a stream was established, by status: `405` a non-GET method, `400` a
   malformed `after_seq`, `404` an unknown `meeting_id` (all four series,
   `other` included, are exported at `0` from start). A consumer whose every
   subscribe is rejected never appears in the gauge above — from quorum's side
   it is indistinguishable from one that never connected — so this counter
   rising with `quorum_sse_clients` at `0` is the refused-subscription loop:
   typically a stale or typo'd `meeting_id`, or a bad `after_seq` after a
   restart. The consumer sees each 4xx answer itself; fix its request, not
   quorum. While refusals continue, one `sse subscription rejected` warn line
   a minute names the method and status, never the `meeting_id`.

## Resources

One process, on one event loop, decodes, denoises, resamples and encodes all
meeting audio. When it saturates or runs short of memory, Discord audio packets
drop, the voice watchdog rejoins and transcription requests time out and count
as `transcribe` errors, although the services are healthy. Quorum does not
evaluate an alert on these gauges, so read them yourself before blaming the
transcription or TTS service.

1. `quorum_event_loop_lag_seconds` is the mean event-loop delay over the last
   completed minute: near `0` when idle. An audio frame is 20 ms, so a mean that
   stays in the tens of milliseconds means the loop is not keeping up.
2. `quorum_process_resident_memory_bytes` and
   `quorum_process_heap_used_bytes` move with the meetings quorum holds. Compare
   reads hours apart at a similar load: growth that never comes back down is a
   leak. Audio buffers and WebAssembly memory show only in the resident size.
3. Check how many people are speaking in the live meetings, `quorum_meetings`
   (ended meetings stay held for `QUORUM_MEETING_RETENTION_S`) and
   `QUORUM_MAX_MEETINGS`. Lowering either setting takes a restart, and a restart
   drops every meeting and scheduled join quorum holds in memory.

## Tool errors

Group the `tool call failed` lines by `error_code`, then by their `meeting_id`
to see which meeting each failure is about. `blocked`, `lobby_timeout`,
`not_live`, `invalid_argument` and `not_found` are answers about one meeting or
one request, not a service problem. `rate_limited` and `upstream_error` across
many meetings point back to the sections above. If the errors started with a
new quorum version, follow [release-rollback.md](release-rollback.md).

## After

- The `metrics alert cleared:` info line marks the end. Confirm the gauges are
  back to 1 and the error counters have stopped rising across two reads, then
  check a live meeting's transcript is moving again.
- Record the cause and what was done in the issue that tracked the incident.
