# betty-sim

A scriptable Discord "simulated participant" for end-to-end testing of Betty in the
`testing-betty` server. It joins a voice channel, speaks scripted lines synthesized through the
Kokoro TTS gateway, and posts scripted chat lines, so one-, two- and three-person conversations
can be run against the real hive/Quorum stack.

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

| Key                    | Required | Meaning                                                           |
| ---------------------- | -------- | ----------------------------------------------------------------- |
| `GUILD_ID`             | yes      | `testing-betty` guild id                                          |
| `VOICE_CHANNEL_ID`     | yes      | channel the bots join                                             |
| `TEXT_CHANNEL_ID`      | yes      | channel chat lines are posted to                                  |
| `DISCORD_TOKEN`        | yes*     | fallback token for speakers without their own                     |
| `DISCORD_TOKEN_<NAME>` | no       | per-speaker token, e.g. `DISCORD_TOKEN_ALICE`                     |
| `TTS_URL`              | no       | Kokoro gateway, default `https://tts-gw.hivecommons.dev`          |
| `TTS_TOKEN`            | no       | `X-API-Key` for the gateway; when unset, voice steps post to chat |

\* At least one token must resolve for every speaker; otherwise validation fails.

Speaker env keys are the display name upper-cased with non-alphanumerics turned into `_`
(`"Alice Smith"` -> `DISCORD_TOKEN_ALICE_SMITH`).

## Scenario format

An ordered JSON list. Steps run top to bottom; order is file order, never reordered.

```json
{
  "name": "two-person",
  "description": "optional",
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
      "wait_for_reply_ms": 30000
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
| `delay_ms`          | no       | `0`     | pause before the step                                                                                                    |
| `wait_for_reply_ms` | no       | `0`     | after the step, wait up to this long for a chat message in `TEXT_CHANNEL_ID` that one of the simulated bots did not send |

Speaker fields: `name` (required), `nickname` (defaults to `name`, max 32 chars, used when one
token drives several speakers), `voice` (defaults to `af_heart`).

Bundled examples: [`one-person.json`](scenarios/one-person.json) (greeting, question, weather slot
fill, chat line, bye), [`two-person.json`](scenarios/two-person.json) (join mid-conversation,
other-addressed line, name-addressed question), and [`three-person.json`](scenarios/three-person.json)
(interjections, room question, name-addressed follow-up).

## Running

All commands below run from the repository root. Install the tool's dependencies once:

```sh
npm install --prefix tools/betty-sim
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

## Tests

The unit tests cover scenario parsing/ordering, env parsing and token resolution, TTS request
shaping (with a mocked `fetch`; no network), PCM upsampling/framing, the opusscript buffer fix,
and CLI dry-run/refusal behaviour:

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
- A group that shares a token joins voice once; overlapping lines from speakers in that group
  cannot play concurrently (steps are sequential anyway).
- Chat replies are recognized by channel id and by not being authored by one of the simulator's
  own bots. Any other user or bot in `TEXT_CHANNEL_ID` counts as a reply.
- `wait_for_reply_ms` listens to live `messageCreate` events only, starting just before the line
  is spoken/posted. The tool does not fetch message history, so a reply posted between steps
  (before the next `wait_for_reply_ms` is armed) is missed.
- The bot needs the Message Content intent for reply detection; voice playback and chat posting
  work without it.
