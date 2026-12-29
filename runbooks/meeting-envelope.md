# Meeting envelope

`QUORUM_MAX_MEETINGS` caps the meetings live at once (default 20); `meeting.join` answers
`rate_limited` above it. This is the measurement behind the default, and how to repeat it (#451).

## Result

The default of 20 is confirmed for meetings on the Vexa platforms (Google Meet, Teams, Zoom). At
20 meetings quorum held 321 MiB of memory and used 14% of one CPU core, and four times the cap
still ran without a fault. It says nothing about meetings whose audio quorum handles itself
(Discord and companion capture); see [Not measured](#not-measured).

## Method

`scripts/load-meetings.mjs` starts `scripts/dev-fake-vexa.mjs` and a fresh quorum per row, joins
the meetings at once, waits until every transcript buffer is full, then measures for 30 s while one
consumer follows `/events` and calls `meeting.status`, `transcript.read` (only new lines, and once
a second a whole buffer), and `chat.post`. It also checks where the unconfigured cap refuses.

```sh
npm run build
npm run load:meetings   # about 8 minutes; options are listed at the top of the script
```

Per meeting the fake sends a 200-character transcript line every 25 ms and a chat line every third
one. That is far faster than speech, to fill the default 2000-segment buffer in under a minute and
to overstate CPU and delivery load.

## Numbers

Run on 2026-12-29: Node 24.24.0, a container limited to 2 CPUs on an AMD Ryzen 5 7600. quorum
idles at 107 MiB. SSE lag is from the fake sending a chat line to the consumer receiving it.
Times are p50 / p95 / max in milliseconds. "Read all" returns 2000 segments, about 1.3 MB. An
earlier run the same day agreed within 7 MiB of peak memory in every row, with worse tail latency
(up to 28 ms).

| Meetings | Events/s | Peak RSS MiB | CPU, % of a core | SSE lag    | `meeting.status` | Read new   | `chat.post` | Read all    |
| -------- | -------- | ------------ | ---------------- | ---------- | ---------------- | ---------- | ----------- | ----------- |
| 5        | 265      | 284          | 11               | 0 / 1 / 8  | 1 / 2 / 6        | 1 / 2 / 4  | 2 / 3 / 8   | 8 / 11 / 11 |
| 10       | 531      | 293          | 14               | 0 / 1 / 12 | 1 / 2 / 8        | 1 / 2 / 9  | 2 / 3 / 10  | 8 / 13 / 13 |
| 20 (cap) | 1063     | 321          | 14               | 0 / 1 / 7  | 1 / 2 / 4        | 1 / 1 / 6  | 1 / 2 / 5   | 7 / 9 / 9   |
| 40       | 2123     | 374          | 17               | 0 / 1 / 8  | 1 / 2 / 5        | 1 / 2 / 6  | 1 / 2 / 6   | 7 / 9 / 12  |
| 80       | 4242     | 494          | 28               | 1 / 2 / 11 | 1 / 2 / 5        | 2 / 2 / 13 | 2 / 4 / 8   | 8 / 11 / 11 |

Every row had no gap in any meeting's `seq` on `/events`, no tool error, no upstream request error,
no Vexa WebSocket reconnect, timeout or error, and no warning in quorum's log. The unconfigured cap
accepted 20 joins and refused the next with `rate_limited`. All meetings were live within 1 s of
joining. CPU does not include the consumer or the fake.

## Sizing

- Above 20 meetings, memory grew by about 3 MiB per meeting. A 512 MiB limit leaves about
  190 MiB over the peak measured at the default cap on the Vexa platforms.
- Memory per meeting follows `QUORUM_TRANSCRIPT_BUFFER` and line length, with one exception read
  from the code, not measured: the record `src/meeting.ts` keeps to drop re-sent lines (`seen`) is
  not trimmed with the buffer, so it grows for as long as a meeting lasts.
- The Vexa bots are the far larger cost. The shipped deploy admits 4 at once
  (`quorum.maxConcurrentBots`, `deploy/base/values.yaml`), each limited to 2560 MiB, so there
  quorum's cap is not the limit reached first.

## Not measured

- Discord and companion-capture meetings: Opus decode, noise suppression, transcription calls and
  spoken replies all cost CPU and memory per meeting. Measure them before raising the cap for a
  deployment that uses them.
- A real Vexa, its bots and their latency.
- Meetings lasting hours, and more than one `/events` consumer.
