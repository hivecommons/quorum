# Runbook: the audio-path release check (betty-sim)

betty-sim ([tools/betty-sim/](../tools/betty-sim/)) is the only harness that exercises quorum's
real voice loop end to end: scripted lines are synthesized through the Kokoro TTS gateway, sent as
Opus into a real Discord voice channel, and pass through the receive noise gate and the
transcription service before Betty answers in voice or chat. The unit tests and the e2e suites
(`test/e2e-discord*.test.ts`, `test/e2e-vexa*.test.ts`) drive fake adapters and never synthesize or
transcribe audio, so a say-quality or transcription-path regression between real meetings is
invisible to CI. By design betty-sim cannot close that gap in CI either: it refuses to run without
`--confirm` and needs the live `testing-betty` Discord server. This runbook is therefore a manual
step for whoever cuts a release, not a workflow.

Decision record: [issue #222](https://github.com/hivecommons/quorum/issues/222), option A.

## When to run

Run the check before tagging a release whose changes since the last release touch the audio path:

- `src/audio.ts` (PCM upsampling and framing)
- `src/discord/` (adapter, noise gate, runtime, speech)
- `src/tts.ts`
- `src/transcribe.ts`
- the transcription, TTS or noise configuration surface: the `QUORUM_TRANSCRIBE_*`,
  `QUORUM_TTS_*` and `QUORUM_NOISE_*` keys and their defaults in `src/config.ts`

To see whether a release touches any of it:

```sh
git diff --stat v<last-release>..HEAD -- src/audio.ts src/discord src/tts.ts src/transcribe.ts
git diff v<last-release>..HEAD -- src/config.ts   # judge config-key changes by hand
```

A release that changes only other parts of `src/` skips this check. When in doubt, run it: one
dogfood round costs minutes and the scorecard is reusable evidence.

### Dogfood runs between releases

The services around the audio path (Discord's voice gateway, the Kokoro TTS gateway, the
transcription tier) can drift with no change in this repository. When no audio-path release has
happened for a while — a month is the working default — run the same check as a dogfood and file
the report as an issue (with the scorecard and the quorum version it ran against) instead of
attaching it to a release, so drift is caught before it is mistaken for a regression in a release.

## Prerequisites

- A quorum instance built from the release commit, serving the `testing-betty` Discord server with
  Discord, the Kokoro TTS gateway and the transcription service configured — the stack betty-sim
  targets. Build the candidate with `npm run build` and have whoever operates that stack run
  `dist/quorum.mjs` there. Confirm what is running through `GET /healthz`: its `version` must be
  the version being released.
- A betty-sim env file for that server (see
  [tools/betty-sim/README.md](../tools/betty-sim/README.md#env-file): `GUILD_ID`,
  `VOICE_CHANNEL_ID`, `TEXT_CHANNEL_ID`, speaker tokens, `TTS_URL`/`TTS_TOKEN`). Keep it outside
  the repository.
- The tool's dependencies, once: `npm install --prefix tools/betty-sim`.

## Run

From the repository root, against the candidate build:

```sh
tools/betty-sim/scripts/run-realistic.sh /secure/path/betty-sim.env
```

That runs every strict scenario in
[tools/betty-sim/scenarios/realistic/](../tools/betty-sim/scenarios/realistic/) and writes
`report.md` under `/tmp/betty-sim/results/realistic/<timestamp>/` (override with `RESULTS_DIR`).
The script exits nonzero when any scenario fails. A single scenario can be re-run alone by naming
it, or directly:

```sh
node tools/betty-sim/bin/betty-sim.js \
  --env /secure/path/betty-sim.env \
  --scenario tools/betty-sim/scenarios/realistic/standup-2.json \
  --confirm
```

For a release that changes noise handling (`src/discord/noise.ts` or any `QUORUM_NOISE_*` key),
also run the 8 dB SNR noisy-room battery twice against the same build — once with
`QUORUM_NOISE_SUPPRESSION=rnnoise` and once with `gate` — and compare the two scorecards and
quorum's per-speaker noise counters, as described in
[tools/betty-sim/README.md](../tools/betty-sim/README.md#noisy-room-battery).

## Read the result

`report.md` holds one section per scenario with its scorecard row and the per-line PASS/FAIL
verdicts. A strict scenario that fails blocks the release, but a single failed line does not by
itself prove a quorum regression: the TTS gateway, the transcription service or the room state can
fail a line too. Re-run the failing scenario alone before diagnosing; if the failure does not
reproduce, note that in the report rather than re-running the whole battery until it passes.

## Record the scorecard next to the release

Attach the report to the GitHub release and say the verdict in the release notes:

```sh
cp /tmp/betty-sim/results/realistic/<timestamp>/report.md betty-sim-report-v<version>.md
gh release upload v<version> betty-sim-report-v<version>.md --repo hivecommons/quorum
gh release edit v<version> --repo hivecommons/quorum \
  --notes "Audio-path check (betty-sim realistic batteries): PASS — see betty-sim-report-v<version>.md"
```

Use `FAIL` in the notes only when shipping anyway was a deliberate call; otherwise see below.

## If it fails

1. Do not push the tag. The release is blocked until the scorecard passes, or until the failure is
   shown to be outside quorum (an external service, the room) — record that finding with the
   report so the next release does not rediscover it.
2. Reproduce at unit level where possible: the audio path's behaviour is deterministic enough that
   most causes (gate thresholds, framing, cadence) can be pinned with a test under `test/`, next
   to the existing `frameRms` and noise-gate tests.
3. Fix forward on a branch, re-run the failing scenario, then the full battery.
4. If a release with a failing audio path has already shipped, follow
   [runbooks/release-rollback.md](release-rollback.md) to pin the last good bundle first, then fix
   forward.
