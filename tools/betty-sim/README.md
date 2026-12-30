# betty-sim

A scriptable Discord "simulated participant" for end-to-end testing of Betty in the
`testing-betty` server. It joins a voice channel, speaks scripted lines synthesized through the
Kokoro TTS gateway, and posts scripted chat lines, so one-, two- and three-person conversations
can be run against the real hive/Quorum stack.

It is also the repository's audio-path release check: before a release whose changes touch
`src/audio.ts`, `src/discord/`, `src/tts.ts`, `src/transcribe.ts` or the transcription, TTS or
noise configuration, the realistic batteries are run against the candidate build and the
scorecard is kept with the release. That procedure — when it runs, how to record the result and
what a failure blocks — is defined in
[`runbooks/audio-path-release-check.md`](../../runbooks/audio-path-release-check.md).

It is a standalone Node tool with its own `package.json`. It never imports quorum's bundle or
alters `src/`. The small helpers it shares with quorum (PCM upsampling and framing, the
opusscript buffer fix) are copied into [`src/audio.js`](src/audio.js) and
[`src/opus.js`](src/opus.js) with attribution comments.

## Safety properties

- Refuses to run without `--confirm`.
- Only joins the guild and channels named in the env file; no discovery, no DMs.
- Logs what it will do (speaker, mode, line, ids) and never logs token material.
- Leaves voice and destroys every client on SIGINT/SIGTERM, and always in a `finally`.
- Sends audio only; it never records, stores or uploads voice.
- `--dry-run` validates config and scenario, prints the plan, and connects to nothing.

## Creating the bot(s)

In the [Discord Developer Portal](https://discord.com/developers/applications):

1. **New Application** (one per simulated participant, or one shared; see limitations).
2. **Bot**: reset/copy the token. Enable the **Message Content** privileged intent under
   _Bot > Privileged Gateway Intents_. Without it, `wait_for_reply_ms` cannot see replies.
3. **OAuth2 > URL Generator**: scopes `bot`; permissions `View Channels`, `Send Messages`,
   `Connect`, `Speak`, and `Change Nickname` (only needed when one token drives several logical
   speakers). Invite the bot to `testing-betty`.
4. Put each token in the env file (see below) and give the bot access to both channels.

## Env file

The env file path is always given on the command line. Start from
[`betty-sim.env.example`](betty-sim.env.example); keep the real file outside the repo.

| Key                    | Required | Meaning                                                              |
| ---------------------- | -------- | -------------------------------------------------------------------- |
| `GUILD_ID`             | yes      | `testing-betty` guild id                                             |
| `VOICE_CHANNEL_ID`     | yes      | channel the bots join                                                |
| `TEXT_CHANNEL_ID`      | yes      | channel chat lines are posted to                                     |
| `DISCORD_TOKEN`        | yes\*    | fallback token for speakers without their own                        |
| `DISCORD_TOKEN_<NAME>` | no       | per-speaker token, e.g. `DISCORD_TOKEN_ALICE`                        |
| `TTS_URL`              | no       | Kokoro gateway, default `https://tts-gw.hivecommons.dev`             |
| `TTS_TOKEN`            | no       | `X-API-Key` for the gateway; when unset, voice steps post to chat    |
| `REPLY_VOICE`          | no       | which voice speakers count as a reply: `bot` (default), `any`, `off` |

\* At least one token must resolve for every speaker; otherwise validation fails.

Speaker env keys are the display name upper-cased with non-alphanumerics turned into `_`
(`"Alice Smith"` -> `DISCORD_TOKEN_ALICE_SMITH`).

## Scenario format

An ordered JSON list. Steps run top to bottom; order is file order, never reordered.

```json
{
  "name": "two-person",
  "description": "optional",
  "strict": true,
  "speakers": [
    { "name": "Ana", "nickname": "Ana (sim)", "voice": "af_heart" },
    { "name": "Ben", "nickname": "Ben (sim)", "voice": "am_michael" }
  ],
  "steps": [
    {
      "speaker": "Ana",
      "mode": "voice",
      "text": "Betty, what is on the schedule?",
      "delay_ms": 500,
      "expectation": { "reply": "yes", "by_s": 30 }
    },
    {
      "speaker": "Ben",
      "mode": "voice",
      "text": "Sorry, I was on mute.",
      "delay_ms": 250,
      "overlap": true,
      "filler": true
    },
    { "speaker": "Ben", "mode": "chat", "text": "Just joined." }
  ]
}
```

| Field               | Required | Default | Meaning                                                                                                                  |
| ------------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `speaker`           | yes      |         | must match a declared speaker `name`                                                                                     |
| `mode`              | yes      |         | `voice` (synthesize + play) or `chat` (post)                                                                             |
| `text`              | yes      |         | the line                                                                                                                 |
| `delay_ms`          | no       | `0`     | pause before the step (after the previous clip, unless `overlap` is set; see cadence)                                    |
| `wait_for_reply_ms` | no       | `0`     | after the step, wait up to this long for a chat message in `TEXT_CHANNEL_ID` that one of the simulated bots did not send |
| `overlap`           | no       | `false` | start while the previous voice clip may still be playing: the step begins `delay_ms` after that clip **started**         |
| `interrupt_ms`      | no       | `0`     | start this many ms before the previous voice clip ends (talk-over). Mutually exclusive with `overlap`                    |
| `mumble`            | no       | `false` | deterministic disfluency plus a slightly faster or slower TTS rate                                                       |
| `filler`            | no       | `false` | insert one filler ("uh", "so", "I mean", ...) at a natural seam                                                          |
| `expectation`       | no       |         | `{ "reply": "yes" \| "no" \| "eventual", "by_s": N }`, scored per line (see expectations)                                |

Top-level `strict` (default `false`) makes a failed expectation exit nonzero.

Top-level `noise_snr_db` (optional, -10 to 60) mixes a white-noise bed into every voice line at
that signal-to-noise ratio, measured against the line's own RMS, before it is sent to Discord.
The noise is seeded by step index, so a run is reproducible.

Speaker fields: `name` (required), `nickname` (defaults to `name`, max 32 chars, used when one
token drives several speakers), `voice` (defaults to `af_heart`).

### Cadence

Real conference calls are not strict turn-taking. A normal step waits for the previous voice clip
to finish and then pauses `delay_ms` (the historical behaviour). Two fields loosen that:

- `overlap: true` does not wait for the previous clip; the line starts `delay_ms` after the
  previous clip _started_. Small values simulate a quick handoff, larger ones deliberate crosstalk.
- `interrupt_ms: N` starts the line N ms before the previous clip's estimated end, for talk-over.
  `delay_ms` is ignored on such a step.

Only one voice clip per speaker can be in flight: Discord allows one outgoing stream per
connection, so a step for a speaker whose previous line is still playing waits for it first.
Overlap across different speakers is what makes a call sound human. Both fields need a previous
voice clip to anchor to; the first line just uses `delay_ms`.

`mumble` and `filler` are deterministic: the same scenario produces the same audio every run, so
a failure can be reproduced.

### Expectations and the scorecard

`expectation` scores one line against what the room heard back:

- `yes`: a reply is expected within `by_s` seconds, and the runner waits for it before scheduling
  the next step (the room pauses, like people waiting for an answer).
- `eventual`: a reply is expected within `by_s`, but the conversation keeps moving. Use this when
  Betty may answer a few lines later.
- `no`: silence is expected for `by_s` seconds; a reply is a failure.

A "reply" is either a chat message in `TEXT_CHANNEL_ID` from anyone other than the simulator's own
bots (the signal `wait_for_reply_ms` has always used), or a voice utterance from a non-simulated
speaker in the voice channel. `REPLY_VOICE=bot` (default) accepts non-simulated bots, which is how
Betty appears in `testing-betty`; humans in the room are ignored, so multi-person batteries stay
valid. `REPLY_VOICE=any` also accepts humans (only safe with a clear room); `REPLY_VOICE=off`
scores chat replies only. Voice replies need the bot to see the voice channel's members; the
speaking indicator comes from Discord's voice gateway and no audio is decoded or stored.

At the end of a run the tool prints one row per scored line plus a total:

```text
PASS [8] Dana: reply after 12.3 s (expected yes within 35 s)
FAIL [12] Dana: no reply within 40 s (expected eventual within 40 s)
scorecard realistic-standup: 5/6 lines passed, 1 failed STRICT FAIL
```

A strict scenario with a failed line exits `1`; other runs keep the historical exit `0`.
Scenarios without expectations remain valid and unscored.

Bundled examples: [`one-person.json`](scenarios/one-person.json) (greeting, question, weather slot
fill, chat line, bye), [`two-person.json`](scenarios/two-person.json) (join mid-conversation,
other-addressed line, name-addressed question), and [`three-person.json`](scenarios/three-person.json)
(interjections, room question, name-addressed follow-up).

### Noisy-room battery

[`noisy-room.json`](scenarios/noisy-room.json) is the 8 dB SNR fixture from
hivecommons/hive#21487: one speaker asks Betty two questions with a white-noise bed at
`noise_snr_db: 8` under every line, and the scenario is strict. Run it twice against the same
quorum build, once with the default `QUORUM_NOISE_SUPPRESSION=rnnoise` and once with `gate`, and
compare the scorecards and quorum's per-speaker noise counters. RNNoise should keep the words; the
gate alone is the baseline it is measured against.

### Realistic conference-call pack

[`scenarios/realistic/`](scenarios/realistic/) holds six call scripts written to sound like people
on a call, not scripted turn-taking: 20-40 lines each, 2-3 speakers, handoff gaps of 200-900 ms,
1-3 s topic shifts, occasional overlap and interruption, fillers, and crosstalk.

| Scenario            | People | Lines | Strict | Shape                                                                         |
| ------------------- | ------ | ----- | ------ | ----------------------------------------------------------------------------- |
| `standup`           | 3      | 27    | yes    | fast status round, three questions to Betty (release, blockers, summary)      |
| `standup-2`         | 2      | 24    | yes    | two-token edition of the standup for live runs                                |
| `planning`          | 3      | 33    | yes    | claim-flow design, crosstalk, Betty asked for an opinion and a summary        |
| `incident-triage`   | 3      | 31    | yes    | urgent 502 triage, interruptions, Betty asked for PR/build status and a recap |
| `casual-catchup`    | 2      | 28    | no     | greetings, travel, weather, a joke, backchannels, goodbye                     |
| `correction-heavy`  | 2      | 27    | yes    | misheard names, "no I said...", topic repair, Betty must follow corrections   |
| `multi-topic-drift` | 3      | 32    | no     | rapid work/personal shifts; Betty should stay quiet unless named              |

## Running

All commands below run from the repository root. Install the tool's dependencies once, from the
committed lockfile (`npm ci` fails on any drift between `package.json` and
`package-lock.json`, so the tree an operator runs is the reviewed one — the tool holds Discord
bot tokens, so its dependency tree must not float):

```sh
npm ci --prefix tools/betty-sim
```

Validate without connecting:

```sh
node tools/betty-sim/bin/betty-sim.js \
  --env /secure/path/betty-sim.env \
  --scenario tools/betty-sim/scenarios/one-person.json \
  --dry-run
```

Run for real (requires `--confirm`):

```sh
node tools/betty-sim/bin/betty-sim.js \
  --env /secure/path/betty-sim.env \
  --scenario tools/betty-sim/scenarios/one-person.json \
  --confirm
```

Add `--debug` for playback timing. `npm start --prefix tools/betty-sim -- <args>` is equivalent, with
`<args>` paths relative to `tools/betty-sim`.

### Running the realistic batteries

The realistic pack is a multi-person campaign, so the operator and other humans may be in the
room; the per-line expectations still score the run. Run every script and write a report:

```sh
tools/betty-sim/scripts/run-realistic.sh ~/.config/betty-sim/discord.env
# or a subset:
tools/betty-sim/scripts/run-realistic.sh ~/.config/betty-sim/discord.env standup-2
```

The report goes to `/tmp/betty-sim/results/realistic/<timestamp>/report.md` (override the root
with `RESULTS_DIR=...`), with one log per scenario. The script exits nonzero if any scenario
fails. The 1:1 campaign (`/tmp/betty-sim/run-batch.sh`) stays separate: those batteries require a
room holding only the sim and Betty.

A single round is the same command as any scenario:

```sh
node tools/betty-sim/bin/betty-sim.js \
  --env ~/.config/betty-sim/discord.env \
  --scenario tools/betty-sim/scenarios/realistic/standup-2.json \
  --confirm
```

## Tests

The unit tests cover scenario parsing/ordering, the cadence timing math (normal, overlap,
interrupt, clamping), expectation scoring and the scorecard/exit code, deterministic fillers and
mumbles, env parsing and token resolution, TTS request shaping (with a mocked `fetch`; no
network), PCM upsampling/framing, the opusscript buffer fix, reply-to-step association with
overlapping windows and out-of-order answers, fake-runtime runs that deliver and withhold chat and
voice replies, and CLI dry-run/refusal behaviour:

```sh
npm test --prefix tools/betty-sim
# or, without installing dependencies:
node --test tools/betty-sim/test/*.test.js
```

The tests import only Node built-ins and the tool's dependency-free modules, so they run without
`npm install`. CI (`.github/workflows/ci.yml`, job `tools`) runs them this way. Quorum's own
`npm test` covers `test/**/*.test.ts` for `src/` only and does not include this tool; the tool is
also linted and format-checked by the repository's `npm run lint` (`eslint .` + `prettier --check .`).

## Limitations

- **Token per speaker vs. logical speakers.** The only way to appear as genuinely different
  participants (separate Discord users, separate transcript attribution, overlapping voices) is
  one bot token per speaker: `DISCORD_TOKEN_ALICE`, `DISCORD_TOKEN_BEN`, and so on. With a single
  `DISCORD_TOKEN`, several scenario speakers share one Discord identity; the tool changes that
  bot's nickname between lines (when it has `Change Nickname`), but Discord, Quorum and the
  transcript still see one user. Attribution of those lines will collapse onto one speaker, and
  nickname changes are cosmetic only. Prefer one token per speaker for anything that tests
  speaker attribution.
- A group that shares a token joins voice once, and one Discord user cannot speak twice at the
  same time: overlap between speakers that share a token is serialized. Use one token per speaker
  for talk-over.
- Chat replies are recognized by channel id and by not being authored by one of the simulator's
  own bots. Any other user or bot in `TEXT_CHANNEL_ID` counts as a reply.
- Expectations and `wait_for_reply_ms` listen to live events only (`messageCreate` and, for
  expectations, voice speaking starts). The tool does not fetch message history, so a reply that
  happens before a window opens is missed.
- A reply is scored against the step that prompted it. When the answer carries Discord's reply
  reference (`message.reference.messageId`) to the chat line the simulator posted for a step, it
  settles exactly that step, even with several `eventual` windows open and answers arriving out of
  order. Without a reference (a voice utterance, or a chat line posted without one) the reply goes
  to the most recently asked step that expects one. An uncorrelated answer to an older question can
  therefore be scored against a newer question; a reply reference removes that ambiguity.
- A voice reply is scored as soon as the speaker starts talking. An acknowledgement ("let me
  check") therefore counts as a reply; the transcript is the place to judge answer quality.
- The bot needs the Message Content intent for reply detection; voice playback and chat posting
  work without it.
