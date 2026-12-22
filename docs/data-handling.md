# Participant privacy and data handling

Quorum joins meetings as a bot, captures the audio, transcribes it and can speak and post replies.
This document is the participant-facing half of that: who is told an agent is recording, what data
goes where, how long each hop keeps it, and what `meeting.delete` can and cannot erase. It is the
reference for the join notice below and for anyone operating quorum without hive (README, "Running
quorum without hive"). [docs/contract.md](contract.md) (`quorum.contract/v1`) fixes the behaviour;
this file explains the data story behind it. [SECURITY.md](../SECURITY.md) covers vulnerability
reporting.

## The join notice

When a meeting first goes live, quorum posts one line to the meeting chat — the **join notice** —
before any tool has said or posted anything of substance. It is the notice floor: a participant
who reads the chat knows a bot is present, recording and transcribing, before their words can end
up in a transcript.

- Text: `QUORUM_JOIN_NOTICE`, default
  `This meeting is joined by an AI agent. It records and transcribes the meeting, and may post or speak replies. The transcript is kept by this quorum's operator; ask the meeting host or the operator to have it erased.`
- `off` suppresses it. A consumer that posts its own consent notice — hive does, from its
  `meetings.consent_text`, with `confirm:true` — sets `off` so participants see one notice, not
  two. A standalone operator who turns the notice off takes on the obligation to inform
  participants some other way (see [Obligations of a standalone operator](#obligations-of-a-standalone-operator)).
- The notice is one unconfirmed chat post (the `chat.post` path without `confirm`); the delivery
  verdict and any failure are logged, never surfaced to a tool. It is posted once per meeting,
  whatever made the meeting live: a manual join, a scheduled join (`meeting.schedule`) or an
  approved Discord `/hive join` request.
- A meeting joined while quorum is already in it gets no second notice (that join returns the
  existing meeting). A bot that joins and never goes live posts nothing.
- The notice line stays in the meeting chat history like any line the bot posts; `meeting.delete`
  does not remove chat history (below).

On companion meetings the notice is a line in the companion's outbox window, not the meeting
chat — no bot is in the meeting. The companion's own consent prompt (shown by the companion app
when a person starts a meeting) is the consent gate there; the notice is the chat-visible record.

## Data map

What quorum touches, per hop, and what each hop retains:

| Hop                                                      | What goes there                                                                                                                                                                                                                                                                                                                                 | What quorum controls                                                                                                                                                                                                                |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Meeting platform (Meet, Teams, Zoom via Vexa)            | A bot joins and captures the meeting audio; Vexa transcribes on its side and keeps its own meeting record                                                                                                                                                                                                                                       | `QUORUM_VEXA_URL`, `QUORUM_VEXA_API_KEY_FILE`. Quorum asks Vexa to delete the meeting record on `meeting.delete`; what Vexa retains beyond that is the Vexa operator's policy (see the [vexa-fork-strategy](vexa-fork-strategy.md)) |
| Discord                                                  | The bot joins a voice channel; quorum receives audio, cuts it into utterances and segments in memory only. Nothing is written to disk                                                                                                                                                                                                           | `QUORUM_DISCORD_TOKEN_FILE`                                                                                                                                                                                                         |
| Companion                                                | A desktop app on a person's own computer captures their meeting client's audio and microphone and streams it to quorum; quorum segments and transcribes it in memory only. With `QUORUM_COMPANION_TEXT_SEGMENTS` the companion transcribes locally and only text segments arrive — that audio never reaches quorum or its transcription service | `QUORUM_COMPANION_*`                                                                                                                                                                                                                |
| Transcription service (Whisper, `QUORUM_TRANSCRIBE_URL`) | The audio clip of each utterance, plus the bot's display name and the hotword vocabulary (`QUORUM_TRANSCRIBE_HOTWORDS`) as hints                                                                                                                                                                                                                | Quorum sends the clip and forgets it. Clips already sent cannot be recalled or erased by quorum; what the service retains is its operator's policy                                                                                  |
| TTS service (Kokoro, `QUORUM_TTS_URL`)                   | Only text a consumer asked quorum to speak (never participant speech or transcript text unless a consumer chooses to speak it)                                                                                                                                                                                                                  | Sent, then cached in quorum's memory                                                                                                                                                                                                |
| Quorum's transcript buffer                               | Final segments and chat events, in memory, per meeting: the last `QUORUM_TRANSCRIPT_BUFFER`=2000                                                                                                                                                                                                                                                | `meeting.delete` clears it; a meeting is forgotten `QUORUM_MEETING_RETENTION_S`=3600 after it ends (checked every 60 s)                                                                                                             |
| Quorum's TTS clip cache                                  | Synthesized speech, keyed by voice and text, shared by every meeting, at most `QUORUM_TTS_CACHE_MAX_BYTES`=33554432 of PCM, least recently used first                                                                                                                                                                                           | Never written to disk; `meeting.delete` cannot erase it (clips are shared across meetings)                                                                                                                                          |
| The consumer (hive, or any MCP client)                   | Everything on `/events` and `transcript.read`: the transcript, chat lines, participant names                                                                                                                                                                                                                                                    | Whatever a consumer stores is the consumer's retention. Quorum cannot reach it                                                                                                                                                      |
| Logs and metrics                                         | Logs carry meeting ids and error text; secrets read from `QUORUM_*_FILE`s are redacted. Metrics labels come from fixed sets — no meeting ids, user ids, URLs or error strings                                                                                                                                                                   | Nothing is pushed; a scraper pulls `/metrics`                                                                                                                                                                                       |

Quorum stores nothing on disk and uses no database: every buffer above is process memory, and a
restart loses it. Schedules (`meeting.schedule`) are memory too.

## What `meeting.delete` does

`meeting.delete` is the erase tool, and its reach is bounded:

1. The bot leaves the meeting.
2. On Vexa platforms quorum asks Vexa to delete its meeting record (`DELETE
   /meetings/{platform}/{native_id}`); on Discord and companion there is nothing upstream to
   erase (audio and transcripts exist only in quorum's memory).
3. Quorum clears its transcript buffer for the meeting and forgets the meeting.

It does **not** erase:

- Clips already sent to the transcription service (what that service retains is its operator's
  policy).
- The TTS clip cache — clips are keyed by voice and text and shared by every meeting.
- Chat lines the bot already posted, including the join notice: they stay in the meeting chat
  history (a Discord channel keeps them like any message).
- Anything a consumer already read over `/events` or `transcript.read` — hive's storage, or an
  MCP client's copy.
- Companion outbox lines the companion app already fetched.

A participant asking for erasure should be told what `meeting.delete` does reach (the live
transcript and the Vexa-side meeting record) and what only the operator of the transcription
service can reach.

## Obligations of a standalone operator

Running quorum without hive means the obligations hive otherwise carries are yours:

- **Notice.** Keep the join notice on (the default), or replace its text with your own that names
  you or your organisation as the operator. If you set it `off`, you must inform participants
  another way before recording — quorum will not.
- **Know your hops.** Participants' speech reaches at least the meeting platform (via your Vexa
  deployment) and, on Discord and companion meetings, your transcription service. Tell
  participants where their audio and transcript go when your jurisdiction or the meeting
  platform's terms require it.
- **Guard the bearer token.** Whoever holds `QUORUM_TOKEN_FILE`'s value can read every live
  transcript and drive the meeting tools. Keep quorum on loopback or behind a TLS-terminating
  reverse proxy (README, "Running quorum without hive").
- **Erase on request.** `meeting.delete` is the tool; its limits above are the honest answer to a
  participant who asks what erasure means.
