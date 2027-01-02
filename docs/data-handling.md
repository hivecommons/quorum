# Data handling

Decided in [#240](https://github.com/hivecommons/quorum/issues/240) (Option A, 2026-12-23):
quorum's participant-privacy posture is a **notice floor plus a documented data map**. Any
consumer — hive first, a standalone operator second — inherits a join notice posted in the
meeting chat unless it suppresses `QUORUM_JOIN_NOTICE` because it posts its own, and this file is
the data-handling story for whatever quorum touches: what data exists, where it goes, how long
each hop keeps it, and what `meeting.delete` can and cannot reach.

This is an engineering document, not legal advice. An operator subject to a specific
consent regime (two-party-consent jurisdictions, workplace-recording law, GDPR) adapts the
notice text and the retention knobs below to it.

## The notice floor

- `QUORUM_JOIN_NOTICE` (default on) is the text posted **in the meeting chat** the first time a
  meeting goes live: once per meeting, before a consumer's own first line in practice, never
  part of a tool result, best effort — when the meeting chat is closed to the bot the notice
  cannot be posted, and quorum logs one `join notice not posted` warn so the operator sees it.
- The default text says what a participant needs to know without reading documentation: an AI
  assistant joined, it transcribes, and it can be made to leave and its transcript erased.
  Replace the text for jurisdiction-specific wording; set it to an off word (`off`, `none`,
  `false`, `no`, `0`) or empty to suppress it entirely — which is what a consumer that posts its
  own consent notice does (hive posts `meetings.consent_text` on join, so hive's deployment sets
  `QUORUM_JOIN_NOTICE=off`).
- Platform reach: on Meet the notice is posted through the Vexa bot's chat, and on Teams through
  it too when the Vexa deployment serves Teams chat (the hivecommons/vexa fork does; pre-1.0
  upstream Vexa answers 422 for Teams, see [vexa-compatibility.md](vexa-compatibility.md)). On
  Zoom no pre-1.0 Vexa, the fork included, serves in-meeting chat, so the notice is logged as
  not posted; upstream's 1.0 tree has a Zoom chat sender and the fork gets it with its port
  ([roadmap.md](roadmap.md#the-two-chat-gaps-on-vexa)). On Discord it goes into the voice
  channel's text chat. Where the Vexa behind quorum cannot post the notice (Zoom on any pre-1.0
  Vexa, Teams on pre-1.0 upstream), an operator who needs participants told must give it another
  way (for example the meeting invite). The **companion** platform is exempt: no bot joins
  anything, and the desktop companion's own consent prompt — accepted before any audio is
  captured — is the consent gate for those meetings.
- A scheduled join (`meeting.schedule`) fires the ordinary `meeting.join` path and the same
  notice rules: the meeting nobody is watching live at join time is still noticed when it goes
  live.

## Data map, hop by hop

What quorum touches, per platform. Quorum reads the Vexa, transcription and TTS credential files
on use and holds no secrets beyond that, except the bearer token and the Discord bot token, which
it reads once at startup and holds for the process lifetime; its logs are JSON lines on stderr with
secrets redacted and no transcript content; metrics labels come from fixed sets (no meeting ids,
user ids or text).

| Hop                                                                                      | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                               | How long                                                                |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **Vexa bots** (Meet, Teams, Zoom; the operator's `QUORUM_VEXA_URL`)                      | The bot joins with `recording_enabled: false` and produces the transcript. Vexa keeps the full transcript of a meeting until `meeting.delete` erases it (see below). What the Vexa deployment itself retains beyond that store is governed there (the shared deployment is the fork: [docs/vexa-fork-strategy.md](vexa-fork-strategy.md); a standalone operator on upstream Vexa sets it in their own deployment, see [docs/vexa-compatibility.md](vexa-compatibility.md)). | Until `meeting.delete`; the operator's Vexa retention policy otherwise  |
| **Discord voice**                                                                        | Each speaker's audio, received by the bot, noise-filtered (`QUORUM_NOISE_*`), cut into utterances and sent for transcription. Discord and the companion have no upstream transcript store: the window quorum holds is everything that ever existed outside the STT service.                                                                                                                                                                                                 | Audio is processed in flight; nothing is persisted by quorum            |
| **Whisper transcription service** (`QUORUM_TRANSCRIBE_URL`, Discord and companion audio) | Utterance audio as PCM, plus the bot's display name and the hotword vocabulary as prompt. Whether the service logs or retains requests is a property of that deployment (in the hive deployment it is the shared CPU transcription service, `deploy/`).                                                                                                                                                                                                                     | Operator's service policy                                               |
| **Kokoro TTS service** (`QUORUM_TTS_URL`, Discord and companion `say`)                   | The **text of lines agents speak** (never participant speech) and the voice id; answers PCM audio.                                                                                                                                                                                                                                                                                                                                                                          | Operator's service policy                                               |
| **Egress proxy** (`QUORUM_EGRESS_PROXY`, if set)                                         | All outbound traffic that `NO_PROXY` does not exempt; Discord voice audio only with `socks5://`. The proxy sees which hosts quorum reaches. It can also read what goes to a service over plain `http://` or `ws://`: utterance audio, transcripts from Vexa and lines to be spoken.                                                                                                                                                                                         | Operator's proxy policy                                                 |
| **Quorum transcript buffer**                                                             | The last `QUORUM_TRANSCRIPT_BUFFER`=2000 buffered events per meeting (final segments for `transcript.read`, segment and chat events for `/events` replay, one shared bound). A live follower receives everything as it happens whatever the buffer holds; the bound only limits how far back a late reader can see.                                                                                                                                                         | Until evicted by newer events, `meeting.delete`, or the retention sweep |
| **Ended meetings**                                                                       | An ended meeting and its buffer stay readable for `QUORUM_MEETING_RETENTION_S`=3600 after it ended, then quorum forgets the meeting entirely.                                                                                                                                                                                                                                                                                                                               | `QUORUM_MEETING_RETENTION_S`                                            |
| **TTS clip cache** (Discord and companion speech)                                        | Synthesized clips of spoken lines, keyed by **voice and text**, shared by every meeting, at most `QUORUM_TTS_CACHE_MAX_BYTES`=33554432 of 24 kHz mono PCM, least recently used dropped first. It holds agent-authored lines (which may quote participants), never participant audio.                                                                                                                                                                                        | Until evicted by size; **`meeting.delete` cannot erase it**             |
| **Companion audio**                                                                      | A person's own meeting client audio and microphone, captured by the desktop companion after its consent prompt and relayed as PCM (or, with `QUORUM_COMPANION_TEXT_SEGMENTS`, transcribed on their own computer and only the text relayed). Nothing is stored; utterances are transcribed in flight.                                                                                                                                                                        | In flight only                                                          |
| **Consumer side**                                                                        | Whatever the consumer (hive, a standalone MCP client) stores from `/events`, `transcript.read` and its own notes. Outside quorum's reach entirely.                                                                                                                                                                                                                                                                                                                          | The consumer's policy                                                   |

## What `meeting.delete` does and cannot reach

`meeting.delete` erases a meeting's transcript on demand — sooner than the retention sweep:

- **Meet, Teams, Zoom**: it makes the bot leave (without the leave drain) and calls Vexa's
  `DELETE /meetings/{platform}/{native_id}`, erasing the **upstream transcript Vexa holds**,
  then clears quorum's own buffer and forgets the meeting.
- **Discord and companion**: there is no upstream transcript store to erase; the bot leaves
  (Discord) and quorum clears its buffer and forgets the meeting.

It **cannot** reach:

- the **TTS clip cache** — clips are keyed by voice and text and shared by every meeting, so
  erasing one meeting's clips is not possible; a full purge is a process restart (the cache is
  in memory only);
- audio already sent to the **transcription service**, or anything that service logged;
- text already sent to the **TTS service**, or clips it synthesized;
- copies the **consumer** holds (hive's meeting notes, a standalone client's transcript log);
- anything the **Vexa deployment** retains outside its transcript store.

An operator who promises a participant "erase the transcript" therefore means: quorum's window,
and on Meet/Teams/Zoom the Vexa transcript store. Say so, or scope the promise to what a delete
reaches.

## What a standalone operator takes on

Running quorum without hive (README, "Running quorum without hive") means no other component
posts a consent notice or holds a data-handling story — the obligation the notice floor and this
file exist to cover. Concretely:

1. **Decide the notice.** The default floor is on; either keep it, set `QUORUM_JOIN_NOTICE` to
   the wording your consent regime needs, or — if your client posts its own notice on join, like
   hive does — suppress it and post yours before anything else.
2. **Know your hops.** Your Vexa, transcription and TTS services are yours: their request logs
   and retention are part of your data map, and `QUORUM_TRANSCRIBE_HOTWORDS` sends the bot's
   name and vocabulary with every transcription request. An egress proxy is a hop too: use
   `https://` service URLs, or `NO_PROXY`, for what it should not be able to read.
3. **Scope what you promise.** `meeting.delete` reaches what the section above says. If you
   store transcript events client-side, deletion is your job too.
4. **Tune the knobs.** `QUORUM_MEETING_RETENTION_S` and `QUORUM_TRANSCRIPT_BUFFER` bound how
   long and how far back quorum itself serves meeting content; lower them for a stricter
   posture.
5. **Keep the token on loopback, behind TLS, or behind a pod-network ingress restriction.** The
   bearer token is the only authentication on `/mcp` and `/events`; the README's deployment notes
   cover the listening address and its trust scope.
