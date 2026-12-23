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

## Who is affected

Anyone in a meeting quorum has joined. Hive keeps running, but Spektacular and
the research agents stop hearing the meeting, or the bot stops speaking or
posting. Treat it as user-impacting while a meeting is live.

## Read the signals

Metrics need the same bearer as `/mcp`. On the host that runs quorum, the token
is in the file named by the process's `QUORUM_TOKEN_FILE`:

```sh
curl -fsS -H "Authorization: Bearer $(cat "$QUORUM_TOKEN_FILE")" \
  http://127.0.0.1:8765/metrics | grep -E '^quorum_(adapter_connected|meetings|upstream_requests_total|transcript_segments_dropped_total|companion_requests_rejected_total|http_unauthorized_total|say_delivery_failures_total|tool_calls_total)'
```

Use the address from `QUORUM_LISTEN` if it is not the default. Counters reset
when quorum restarts, so compare two reads a minute apart rather than one
absolute value. Logs are JSON lines on stderr; every failed tool call logs
`tool call failed` with `tool` and `error_code`, and with `meeting_id` when the
call names a meeting, so failures can be attributed to one meeting with
several live. A `meeting.join` that fails carries no id in its tool result;
its own `meeting.join failed` line logs the id quorum minted for it. Every
state transition logs `meeting state changed` with `meeting_id`, `platform`
and `state`, so a meeting's whole lifecycle is in the logs without an
`/events` subscriber.

| Signal                                                                            | What people see                                                                | Go to                           |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------- |
| `quorum_http_unauthorized_total` rising                                           | Every route refuses its clients while `/healthz` stays green                   | [Auth](#auth)                   |
| `quorum_adapter_connected{adapter="vexa"} 0`                                      | Meet, Teams and Zoom: no new transcript or chat events                         | [Vexa](#vexa)                   |
| `quorum_upstream_requests_total{service="vexa",outcome="error"}` rising           | Meet, Teams and Zoom: `meeting.join`, `chat.post`, `say` fail                  | [Vexa](#vexa)                   |
| `quorum_upstream_requests_total{service="transcribe",outcome="error"}` rising     | Discord and companion: transcription slow or retrying                          | [Transcription](#transcription) |
| `quorum_transcript_segments_dropped_total` rising                                 | Discord and companion: speech missing from the transcript                      | [Transcription](#transcription) |
| `quorum_companion_requests_rejected_total{route="segments",status!="409"}` rising | Companion in text-segment mode: speech missing from the transcript             | [Transcription](#transcription) |
| `quorum_upstream_requests_total{service="tts",outcome="error"}` rising            | Discord and companion: `say` answers `upstream_error`, the bot is silent       | [TTS](#tts)                     |
| `quorum_say_delivery_failures_total` rising                                       | Discord: the bot's lines are cut short while the TTS service is healthy        | [TTS](#tts)                     |
| `quorum_adapter_connected{adapter="discord"} 0`                                   | Discord tools answer `platform_unavailable`                                    | [Discord](#discord)             |
| `quorum_tool_calls_total{outcome="error"}` rising with none of the above          | Tool calls fail for a reason quorum itself returns                             | [Tool errors](#tool-errors)     |
| `quorum_meetings{state="failed"}` above 0                                         | Meetings failing: joins or live meetings dying while the adapters look healthy | [Meetings](#meetings)           |
| `quorum_meetings{state="live"}` 0 while a meeting should be running               | No meeting is live: either nothing was joined or it already ended              | [Meetings](#meetings)           |

Every adapter series — `vexa`, `discord` and `companion` alike — exists only
when that adapter is configured; a missing series is a configuration question,
not an outage. `quorum_adapter_connected{adapter="companion"}` exists when
`QUORUM_TRANSCRIBE_URL` is set or `QUORUM_COMPANION_TEXT_SEGMENTS` is on, and
is then 1; a deployment without the companion exports no companion series at
all. The series never reflects the transcription service's health; for the
companion use the `transcribe` and `tts` counters instead, or, in text-segment
mode, the step in [Transcription](#transcription).

If a scraper is added later, these expressions are the user-impact alerts:

```promql
quorum_adapter_connected == 0
sum by (service) (rate(quorum_upstream_requests_total{outcome="error"}[5m]))
  / sum by (service) (rate(quorum_upstream_requests_total[5m])) > 0.2
sum by (adapter) (increase(quorum_transcript_segments_dropped_total[5m])) > 0
sum by (reason) (increase(quorum_say_delivery_failures_total[5m])) > 0
sum(quorum_meetings{state="failed"}) > 0
```

The upstream error ratio counts every retry, so it can rise while each segment
still succeeds on a later try. A rising `quorum_transcript_segments_dropped_total`
is speech that is actually lost.

## Meetings

Logs: `meeting state changed` (one per transition, with `meeting_id`,
`platform`, `state` and `reason`), `meeting retention sweep` (debug, with how
many terminal meetings were forgotten).

`quorum_meetings` is the only signal about the meetings themselves: the
adapter gauges and the counters above can all be healthy while every meeting
fails at `joining` or `lobby`. Read it with two reads a minute apart — it is
computed at scrape time from what quorum tracks in memory, and it starts at
zero after a restart.

1. `quorum_meetings{state="failed"}` names the platform in its label; the
   `reason` on the failed meeting's `meeting state changed` line (or the
   matching `meeting.join failed` line) says why. `join_error`,
   `audio_connection_lost` and `lobby_timeout` point back at the sections
   above for that platform; failures across platforms at once point at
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

## Auth

Logs: `unauthorized request` (at most one line a minute while it continues).

Every route except `/healthz` needs the bearer token from the file named by
`QUORUM_TOKEN_FILE`. A rising `quorum_http_unauthorized_total` means the token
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

## Vexa

Logs: `vexa ws closed`, `vexa ws error`, `vexa ws error frame`, `vexa ws: no
pong, reconnecting`, `vexa ws: no API key, retrying`, `vexa: resync failed`.
The error frames come from the gateway itself and carry the `meeting_id` and
Vexa `native_id` they could be routed to.

1. Quorum reconnects the websocket on its own with jittered backoff up to
   `QUORUM_VEXA_WS_BACKOFF_MAX_MS` (30 s). A gauge that is 0 for longer than
   that is not a blip.
2. `vexa ws: no API key, retrying` means the file at `QUORUM_VEXA_API_KEY_FILE`
   is missing or empty. Hive writes it from its keystore; fix it there. Quorum
   reads the file on use, so no restart is needed.
3. For the hive-oke deployment, check the shared service in namespace
   `meetings`:
   ```sh
   kubectl --context hive-oke -n meetings get pods
   bash deploy/hive-oke/smoke.sh
   ```
   `smoke.sh` checks the gateway, `/ws`, chat and speak routes with the tenant
   key and cleans up after itself. Fix what it reports in the Vexa deployment
   (see [deploy/hive-oke/README.md](../deploy/hive-oke/README.md)).
4. Running bots survive a quorum restart: a restarted quorum asked to join the
   same meeting adopts the bot. Restarting quorum is safe if the websocket will
   not come back, but it will not fix a gateway that is down.
5. On every reconnect quorum re-reads each live meeting's bot over REST to
   catch what changed while the feed was down. `vexa: resync failed` (one
   retry, `QUORUM_VEXA_RESYNC_RETRY_MS` later) means the gateway answered the
   websocket but not that REST read, and the meeting named in the line keeps
   its old state until the feed or a `meeting.status` reports the truth — a
   meeting stuck `live` long after it ended points at the gateway, not at the
   meeting. Check it as in step 3.

## Transcription

Logs: `discord: transcription failed; segment dropped`,
`companion: transcription failed; segment dropped`,
`transcript buffer overflow: oldest history dropped`. All carry `meeting_id`.

Each segment is retried up to `QUORUM_TRANSCRIBE_MAX_ATTEMPTS` (4) on 429, 5xx
or no answer before it is dropped and counted in
`quorum_transcript_segments_dropped_total`, so a dropped segment means the
service was unavailable for several seconds. Speech in that window is lost; it is not
replayed later.

1. On hive-oke the realtime tier is Service `vexa-transcription:8000`
   (Deployment `vexa-transcription-rt`, 2 replicas):
   ```sh
   kubectl --context hive-oke -n meetings get deploy vexa-transcription-rt
   kubectl --context hive-oke -n meetings get pods -l app.kubernetes.io/name=vexa-transcription-rt
   ```
   Restarts with probe failures point at CPU saturation: a busy worker answers
   `/health` late (the deployment README explains the 5 s probe timeout).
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
5. A meeting longer than `QUORUM_TRANSCRIPT_BUFFER` (2000) final segments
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
`discord: speech playback failed`.

1. On hive-oke the service is `vexa-tts:8880`:
   ```sh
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
   then), and `playback_error` counts a clip the audio player could not play,
   which drops the rest of its line. The bot's lines are cut short while the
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
`discord: meeting failed, the audio connection was lost`.

1. A failed login is almost always the token in `QUORUM_DISCORD_TOKEN_FILE`
   (revoked, rotated, or the file is empty). Discord login only happens at
   start, so after fixing the token restart quorum (hive supervises and restarts
   it).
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
   only a connection that is not `Ready` for the whole window counts.
5. The bot silent in every guild at once - no voice state updates, no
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

## Tool errors

Group the `tool call failed` lines by `error_code`, then by their `meeting_id`
to see which meeting each failure is about. `blocked`, `lobby_timeout`,
`not_live`, `invalid_argument` and `not_found` are answers about one meeting or
one request, not a service problem. `rate_limited` and `upstream_error` across
many meetings point back to the sections above. If the errors started with a
new quorum version, follow [release-rollback.md](release-rollback.md).

## After

- Confirm the gauges are back to 1 and the error counters have stopped rising
  across two reads, then check a live meeting's transcript is moving again.
- Record the cause and what was done in the issue that tracked the incident.
