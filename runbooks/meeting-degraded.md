# Runbook: meeting participation degraded while /healthz is green

`GET /healthz` only proves the quorum process is listening. It does not check
Vexa, Discord, the transcription service or the TTS service, so every failure
below leaves it answering `{"ok":true,...}` while people in a meeting lose the
transcript, the chat or the bot's voice. `GET /metrics` is where these show up.

## Who is affected

Anyone in a meeting quorum has joined. Hive keeps running, but Spektacular and
the research agents stop hearing the meeting, or the bot stops speaking or
posting. Treat it as user-impacting while a meeting is live.

## Read the signals

Metrics need the same bearer as `/mcp`. On the host that runs quorum, the token
is in the file named by the process's `QUORUM_TOKEN_FILE`:

```sh
curl -fsS -H "Authorization: Bearer $(cat "$QUORUM_TOKEN_FILE")" \
  http://127.0.0.1:8765/metrics | grep -E '^quorum_(adapter_connected|upstream_requests_total|transcript_segments_dropped_total|companion_requests_rejected_total|sse_clients|sse_events_sent_total|tool_calls_total)'
```

Use the address from `QUORUM_LISTEN` if it is not the default. Counters reset
when quorum restarts, so compare two reads a minute apart rather than one
absolute value. Logs are JSON lines on stderr; every failed tool call logs
`tool call failed` with `tool` and `error_code`.

| Signal                                                                            | What people see                                                          | Go to                             |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------- |
| `quorum_adapter_connected{adapter="vexa"} 0`                                      | Meet, Teams and Zoom: no new transcript or chat events                   | [Vexa](#vexa)                     |
| `quorum_upstream_requests_total{service="vexa",outcome="error"}` rising           | Meet, Teams and Zoom: `meeting.join`, `chat.post`, `say` fail            | [Vexa](#vexa)                     |
| `quorum_upstream_requests_total{service="transcribe",outcome="error"}` rising     | Discord and companion: transcription slow or retrying                    | [Transcription](#transcription)   |
| `quorum_transcript_segments_dropped_total` rising                                 | Discord and companion: speech missing from the transcript                | [Transcription](#transcription)   |
| `quorum_companion_requests_rejected_total{route="segments",status!="409"}` rising | Companion in text-segment mode: speech missing from the transcript       | [Transcription](#transcription)   |
| `quorum_upstream_requests_total{service="tts",outcome="error"}` rising            | Discord and companion: `say` answers `upstream_error`, the bot is silent | [TTS](#tts)                       |
| `quorum_adapter_connected{adapter="discord"} 0`                                   | Discord tools answer `platform_unavailable`                              | [Discord](#discord)               |
| `quorum_tool_calls_total{outcome="error"}` rising with none of the above          | Tool calls fail for a reason quorum itself returns                       | [Tool errors](#tool-errors)       |
| `quorum_sse_clients` 0 while a meeting is live                                    | Nobody is following the meeting: hive's event feed is dark               | [Event delivery](#event-delivery) |

The `vexa` and `discord` series exist only when that adapter is configured; a
missing series is a configuration question, not an outage. The companion series
is always exported: `quorum_adapter_connected{adapter="companion"}` is 1 when
`QUORUM_TRANSCRIBE_URL` is set or `QUORUM_COMPANION_TEXT_SEGMENTS` is on, and 0
when neither is, so on a deployment without the companion it reads 0
permanently. It never reflects the transcription service's health; for the
companion use the `transcribe` and `tts` counters instead, or, in text-segment
mode, the step in [Transcription](#transcription).

If a scraper is added later, these expressions are the user-impact alerts:

```promql
quorum_adapter_connected{adapter!="companion"} == 0
sum by (service) (rate(quorum_upstream_requests_total{outcome="error"}[5m]))
  / sum by (service) (rate(quorum_upstream_requests_total[5m])) > 0.2
sum by (adapter) (increase(quorum_transcript_segments_dropped_total[5m])) > 0
```

The upstream error ratio counts every retry, so it can rise while each segment
still succeeds on a later try. A rising `quorum_transcript_segments_dropped_total`
is speech that is actually lost.

## Vexa

Logs: `vexa ws closed`, `vexa ws error`, `vexa ws: no pong, reconnecting`,
`vexa ws: no API key, retrying`, `vexa: resync failed`.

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
`companion: transcription failed; segment dropped`.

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

## Discord

Logs: `discord login failed; Discord tools answer platform_unavailable`,
`discord disabled`, `discord: cannot join voice channel`,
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

## Event delivery

Logs: `sse client connected`, `sse client disconnected` (each with `scope`:
`meeting` for one meeting's stream, `all` for the global one).

1. `quorum_sse_clients` is the number of clients attached to `GET /events`
   right now. While a meeting is live it should be at least 1: hive follows
   every meeting on its own stream. A 0 there with a live meeting means the
   feed is dark — hive never subscribed, or its connection died without a TCP
   close so quorum still counts it (see step 2).
2. A consumer that half-dies (network drop without a close) stays counted, so
   a gauge that never drops is not proof of delivery. Confirm the feed is
   moving: `quorum_sse_events_sent_total` should rise between two reads a
   minute apart while the meeting produces state, segment or chat events. A
   flat counter with a live meeting and an attached client is a consumer not
   reading; hive reconnects on its own (`retry:` is 2 s), so a `sse client
disconnected` / `sse client connected` pair in the logs is a flap, and a
   consumer that flaps repeatedly is on its side of the connection, not
   quorum's.
3. A stream quorum ends itself (the followed meeting was removed) logs
   nothing; only the client going away logs `sse client disconnected`.

## Tool errors

Group the `tool call failed` lines by `error_code`. `blocked`, `lobby_timeout`,
`not_live`, `invalid_argument` and `not_found` are answers about one meeting or
one request, not a service problem. `rate_limited` and `upstream_error` across
many meetings point back to the sections above. If the errors started with a
new quorum version, follow [release-rollback.md](release-rollback.md).

## After

- Confirm the gauges are back to 1 and the error counters have stopped rising
  across two reads, then check a live meeting's transcript is moving again.
- Record the cause and what was done in the issue that tracked the incident.
