# Real-audio fixture for the C1 re-score (spike C / hive#21472)

This directory holds the tooling to turn a consented human recording into the
`phrase-*.raw` fixture that `../score.py` scores. The synthetic fixture failed
the agreed bar (5/15 false early ends at every sensible threshold), so the
C1/C2 decision waits on real audio. This guide is the minimum recording.

## The bar (agreed on hive#21472)

- false early ends on mid-turn pauses **<= 5 %** at the operating threshold;
- true ends **>= 80 %** at the operating threshold;
- median `answer_ms` on addressed spoken lines **>= 300 ms lower** than the
  smart-turn-off baseline, with no addressed line finalized before its last word.

## Speakers and consent

Two speakers (A and B); a third only for the overlap case. Each speaker
consents, in their own voice at the top of the first recording or by signing
`CONSENT.md` (copy `CONSENT-template.md`):

> "I, <first name or alias>, consent to this recording being used under
> CC BY 4.0 as a test fixture for the Hive Betty project, and I agree that
> my name is removed from the fixture."

`prepare.sh` refuses to run without `CONSENT.md`, so write it either way; for
consent given in a speaker's own voice, it records which recording holds the
statement.

Use aliases A/B everywhere in the manifest and transcript. Do not say real
surnames in the audio.

## Devices

One laptop with its **built-in microphone and built-in speakers** (mandatory
for the laptop-speaker case); a headset is fine for the other cases. Record
48 kHz or 44.1 kHz, 16-bit WAV, mono for one mic, stereo for a room mic.

## The five cases (about 3 minutes each)

1. **quiet** - A alone, quiet room. 8 complete sentences: 2 addressed
   ("Betty, what is on the schedule?"), 2 with a mid-sentence pause
   ("I was going to say - actually, hold on - the answer is Thursday"),
   2 with trailing fillers.
2. **noisy** - the same 8 lines with a fan, TV or second room at normal volume.
3. **laptop-speakers** (mandatory) - play a known Betty answer clip through
   the laptop speakers while A talks after it and over its tail, so the mic
   hears Betty. This is the echo row.
4. **overlap** - A and B talk over each other 5-6 times; one overlap contains
   an addressed question.
5. **addressed** - 10 lines containing the exact word "Betty" and 5 lines
   that do not address her.

A mid-sentence pause must stay **inside one phrase file**: the unit of the
fixture is one complete spoken turn, and splitting at the pause would hide
the false-early-end case the model must not trip on.

## Deliverables

- `CONSENT.md` - filled in from the template, one entry per speaker.
- `manifest.json` - one entry per case: case, device, noise, speakers,
  and the start/end (seconds, float) of every addressed line. Schema:
  `manifest.schema.json`.
- `transcript.jsonl` - one JSON object per utterance: utterance id, speaker
  alias, text, start/end (seconds), `addressed` true/false. Schema:
  `transcript.schema.json`.
- one WAV per case, named `case-<n>-<name>.wav` (for example
  `case-3-laptop-speakers.wav`), hand-checked against the transcript.

## Preparing and scoring

```bash
tools/smart-turn/fixture/prepare.sh /path/to/recording-dir /path/to/fixture-dir
```

`prepare.sh` converts every case WAV to mono 16 kHz s16le `phrase-NN.raw`
(one file per utterance, cut at the sentence boundaries from
`transcript.jsonl`), and refuses to continue if a source is not 16-bit PCM
WAV, a transcript entry falls outside its case, or the fixture directory
already holds `phrase-*.raw` files from an earlier run. Then:

```bash
python3.12 -m venv .venv && . .venv/bin/activate
pip install -r tools/smart-turn/requirements.txt
tools/smart-turn/fetch-model.sh .
SMART_TURN_MODEL=./smart-turn-v3.2-cpu.onnx \
  python tools/smart-turn/score.py /path/to/fixture-dir --json c1-real.json
```

Attach `c1-real.json` (and the two live `persona_timings` JSON blobs from
`src/scripts/betty-latency-report.sh`) to hive#21472.

## Where the audio lives

If all speakers consent to public release: attach a tarball under 25 MB to
hive#21472, or upload it as a release asset on this repo with `CONSENT.md`
and the CC BY 4.0 notice. If not public: keep it in the hive's private
object store and post a maintainer-accessible link on the issue; never
attach it to the public issue. Identities are scrubbed either way.
