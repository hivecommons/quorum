# Q2 placement cost benches (spike C)

The measured half of the Q2 cost comparison the maintainer asked for on
[spike C hivecommons/hive#21411](https://github.com/hivecommons/hive/issues/21411) (decision of
2026-12-12): startup and per-utterance latency, resident memory and CPU for the three model
placements the RFC names, on synthetic audio, on a branch that is **never merged** — the PR
these benches ship on is a draft, by that decision. The packaging half (bundle and image size
deltas) is already recorded in [the Q2 section of ../README.md](../README.md#q2-placement-cost);
the sidecar's Docker image size is measured here too.

What is measured, per placement:

| placement                                        | bench              | startup                                                                                                          | per-call                                                                                                         | memory                                              | CPU                              |
| ------------------------------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------- |
| C1 sidecar (Python `onnxruntime` over HTTP)      | `bench_sidecar.py` | spawn to first `GET /healthz` 200 (interpreter, imports, model load), plus an isolated `Detector()` construction | HTTP round trip per `POST /turn-complete`, and the server-side `latency_ms` (Whisper front end + int8 inference) | server `VmRSS` after startup, `VmHWM` after the run | server user+system time per call |
| Quorum in process (`onnxruntime-node@1.31.1`)    | `bench_node.mjs`   | `require()` and session creation                                                                                 | model inference on precomputed Whisper features                                                                  | process RSS and `maxRSS`                            | process CPU per call             |
| Companion (`ort` `=2.0.0-rc.15`, `load-dynamic`) | `companion-bench/` | ONNX Runtime load plus model load                                                                                | Whisper front end and int8 inference, split and summed                                                           | process `VmHWM`                                     | process CPU per call             |

All three benches score the same inputs: the deterministic synthetic fixture from
`gen_synth.py` (eight speech-like phrases, mono 16 kHz s16le, each plus the 100 ms pause
quorum would wait before deciding — the same probe shape `score.py` uses).

## How to run

CI is the intended way: [`.github/workflows/smart-turn-cost.yml`](../../../.github/workflows/smart-turn-cost.yml)
runs on pull requests that touch this directory (and on `workflow_dispatch`) and writes each
placement's table into the job's step summary, uploading the raw JSON as artifacts. The
companion job checks out `hivecommons/quorum-companion` at the pinned commit named in the
workflow and builds the bench against the companion's own `smart_turn.rs` and
`ort_runtime.rs`, so the `ort` numbers are the companion's real code, not a reimplementation.

Locally (the model from [`../fetch-model.sh`](../fetch-model.sh), the companion checked out
next to this repository as `companion/`):

```
python gen_synth.py --out /tmp/st-cost/fixture
python bench_sidecar.py --model ../smart-turn-v3.2-cpu.onnx --fixture /tmp/st-cost/fixture
python precompute_features.py --model ../smart-turn-v3.2-cpu.onnx --fixture /tmp/st-cost/fixture --out /tmp/st-cost/features
node bench_node.mjs --model ../smart-turn-v3.2-cpu.onnx --features-dir /tmp/st-cost/features --ort-dir /path/to/onnxruntime-node-prefix
cargo run --release --manifest-path companion-bench/Cargo.toml -- \
  --runtime companion/src-tauri/smart-turn/libonnxruntime.so \
  --model companion/src-tauri/smart-turn/smart-turn-v3.2-cpu.onnx \
  --fixture /tmp/st-cost/fixture
```

## Reading the numbers

- **Synthetic audio is right for cost, not for quality.** Latency, memory and CPU depend on
  the shape of the work (an 8 s window through the front end and the int8 model), not on the
  audio being real speech. These numbers say nothing about false early ends; that still needs
  the consented real-speech fixture scored with `score.py`.
- **The Node bench is inference only.** The Whisper front end has no JavaScript port in this
  spike, so `bench_node.mjs` scores features precomputed by the sidecar's extractor
  (`precompute_features.py`). When comparing placements, add the front-end cost from the
  companion bench (the closest proxy) to the Node per-call figure; porting the front end to
  JavaScript is additional, unmeasured work that only the Node placement needs.
- **The sidecar's per-call is a round trip** (client wall time including HTTP), while the
  other two are in-process calls; the server-side `latency_ms` field is the comparable
  in-process figure.
- **One x64 Linux runner.** GitHub-hosted `ubuntu-latest`; CPU model and load vary between
  runs, so treat differences under ~20% as noise and compare runs on the same workflow run
  where possible.
- **Startup means different things**: for the sidecar it is a whole process (interpreter plus
  imports plus model); for the other two it is library load plus model load inside an
  existing process. The sidecar also pays container start on top; its Docker image size is
  measured in the workflow.
