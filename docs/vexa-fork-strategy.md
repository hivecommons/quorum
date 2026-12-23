# Vexa fork strategy

Meet, Teams and Zoom — three of quorum's four platforms — run on
[hivecommons/vexa](https://github.com/hivecommons/vexa), a fork of
[Vexa-ai/vexa](https://github.com/Vexa-ai/vexa) that is synced from upstream
daily and carries patches on top. This page records the fork's long-term
direction decided in [#206](https://github.com/hivecommons/quorum/issues/206):
**shrink the carry by offering patches upstream, keep only the hive-specific
build and CI layer, and harden the fork as a first-class project only if
upstream does not take the patches.**

What the carry means for someone running quorum without hive — which tools a
self-hosted plain upstream Vexa serves, verified route by route — is recorded in
[vexa-compatibility.md](vexa-compatibility.md)
([#255](https://github.com/hivecommons/quorum/issues/255)).

## Decision

Option A of [#206](https://github.com/hivecommons/quorum/issues/206), taken by
the hive on 2026-12-22:

1. Inventory the fork's divergences from upstream (this page).
2. Offer the product, robustness and security patches to Vexa-ai/vexa as small
   upstream-sized pull requests, starting with the security dependency floors
   (cheapest, least contentious).
3. Keep the hive-specific build, sync and CI layer as permanent carries — it is
   ours by construction and upstream cannot take it.
4. If upstream is unresponsive or declines the patches, fall back to Option B
   (commit to the hardened permanent fork) — see
   [Fallback](#fallback-to-a-hardened-permanent-fork).

Option A is additive and reversible: nothing is deleted from the fork while
upstreaming runs, and a rejected patch simply remains a carry. It was the
strategist's recommendation in [#206](https://github.com/hivecommons/quorum/issues/206)
because the recurring cost — roughly a dozen issues about fork CVEs, missing CI,
digest pins and sync conflicts, each fixed reactively — comes from carrying
patches upstream could maintain for us.

## The carry today

Snapshot taken 2026-12-22 against upstream `main` at `6b26f7b92`
(`dco-no-override: judge a merge-queue commit by the commits its PR adds
(#2024)`), which is also the merge base: the daily sync keeps the fork at
**0 commits behind** upstream and **101 commits ahead**. The current diff is
**250 files, +11,924 / −4,960 lines**:

| Area                                          | Files | What diverges                                                                 |
| --------------------------------------------- | ----- | ----------------------------------------------------------------------------- |
| `core/`                                       | 149   | meetings (bot, gateway, meeting-api): the product patches below               |
| `.github/`                                    | 37    | 18 added `quorum-*` workflow and tooling files; 19 upstream workflows deleted |
| `docs/`, `runbooks/`                          | 22    | fork runbooks (sync, rollback) plus doc fixes in upstream trees               |
| `deploy/`                                     | 14    | helm readiness probes and image references for the fork's images              |
| `clients/`, `services/`, `scripts/`, `tools/` | 19    | tests, lockfile pins, small fixes                                             |

Reproduce the numbers:

```sh
git fetch upstream
git rev-list --left-right --count main...upstream/main   # 101  0
git diff --stat upstream/main...main
```

## Inventory of the 101 carry commits

Fork pull-request numbers below are
[hivecommons/vexa](https://github.com/hivecommons/vexa) PRs, not quorum PRs.

### A. Fork build, sync and CI layer — permanent carry (~40 commits)

Everything that exists only because _we_ build and deploy the fork:
multi-arch image builds and the daily upstream sync (#1), control-plane image
builds (#4), dropping and keeping out upstream workflows (#5, #33), the
`GITHUB_TOKEN`-only sync (#6), `quorum-ci.yml` and the test suites it runs
(#17, #32, #61, #68), action SHA pinning (#36), OSV / dependency-review /
image-CVE / CodeQL scanning (#39, #45), the CUDA transcription image (#46, #57),
build-matrix fixes (#47, #48), image digest pins and third-party scan
allowlists (#49, #54, #58, #76, #83), the extension parity gate (#87), the
hive workflow applier (#65–#67, #71–#73), and the fork's own runbooks and file
tables (#34, #41, #43, #44, #74, #75, #82).

None of this can go upstream: it publishes to `ghcr.io/hivecommons/`, runs on
hive secrets and repos, and exists to keep upstream workflows out of our
builds. It is documented in the fork's
[`.github/quorum/README.md`](https://github.com/hivecommons/vexa/blob/main/.github/quorum/README.md).

### B. Meeting-bot behaviour — upstreaming candidates (~22 commits)

The load-bearing product patches: the speak route (#3) and its result ledger
(#13), Teams meeting chat (#2, #10, #12, #19), Teams audio capture and mixing
(#7, #11, #15), sentence-by-sentence speech with spoken/failed guarantees
(#15, #16, #18), the listening tone (#20, #38, #56), TTS caching and prewarm
(#9), Meet turn-end-on-silence (#8), hallucination-filter log redaction (#24),
hotwords warm-up (#14), and the STT-overload test fixture fix (#42).

**Caveat — upstream has converged on part of this.** Upstream `main` now has
its own `POST /bots/{platform}/{native_meeting_id}/speak`
(`core/gateway/services/gateway/src/gateway/app.py`) and an `acts.v1`
`chat_send` delivery ledger
(`core/meetings/services/meeting-api/src/meeting_api/chat_delivery.py`), so the
early fork patches #2 and #3 are partially superseded. Upstreaming must start
from the **current diff**, not from the commit history: for each area, check
what upstream's implementation now covers, and offer only the remaining delta
(as of this snapshot the fork still carries its own `listening-tone.ts`,
`tts-playback.ts`, Teams chat/audio work in `core/meetings/services/bot/`, and
gateway contract changes).

### C. Service robustness — upstreaming candidates (~8 commits)

`/ready` probes for admin-api (#53) and signals with helm readiness (#60),
health counters for dropped wakes, retries and model outages (#63, #77),
scoreable interims after a model outage (#79), refusal to boot on non-finite
cost caps (#69, #70), and the flows relative-trigger fix (#78).

### D. Security dependency floors — upstreaming candidates, upstream is behind (~10 commits)

`ws` ≥ 8.23.1 for GHSA-37g9-w4hg-h9qr (#40; upstream floor is `^8.21.0`),
`vite` ≥ 8.3.7 for GHSA-p4f5-76q4-ffq7 (#86; upstream `^8.1.6`), dashboard
`next` 16.4.5 (#21; upstream 16.4.1), `cross-spawn` 7.1.2 (#35), `minimatch`
and `fast-xml-parser` (#50), `katex` 0.18.10 (#51), `dompurify` ≥ 3.5.0 (#55),
`uv` 0.13.4 and python:3.12-slim package upgrades (#64), and the OSV-flagged
batch (#26). Verified against upstream `package.json` floors on 2026-12-22.
These are the cheapest upstream offers: small, isolated, and each fixes a real
advisory upstream still ships.

### E. Docs and test hygiene in upstream trees — upstreaming candidates (~15 commits)

Broken relative links (#28), README folder inventories (#30, #85), stale doc
claims (#27, #29, #31, #81), neutral test fixtures (#37), and test coverage
for extension rendering, npm-locks, changelog-collect, signals guards and SSE
framing (#22, #23, #25, #59, #80, #84, #88).

## Upstreaming queue

Ordered by value over effort:

1. **D — security floors.** One upstream PR per advisory; each is a
   lockfile-plus-floor bump. Highest chance of acceptance, immediately useful
   to upstream users.
2. **E — docs and test hygiene.** Small, uncontroversial.
3. **C — robustness.** `/ready` probes and health counters are general
   operator features, not hive-specific.
4. **B — bot behaviour.** Largest and most valuable; start by diffing against
   upstream's now-existing speak/chat implementations and offering only the
   delta (Teams chat reliability, Teams audio mixing, sentence-by-sentence
   speech, spoken/failed guarantees, listening tone, TTS caching).

Each offer is a normal upstream contribution from the fork's contributors; it
needs no coordination from quorum beyond this queue. When an offer merges
upstream, the fork's copy collapses at the next daily sync — that is the
mechanism by which the carry shrinks. Bucket B's speak and Teams-chat offers are
also what a standalone consumer still needs the fork for
([vexa-compatibility.md](vexa-compatibility.md)): once they land upstream, that
page's table reads "yes" everywhere and the fork stops being a standalone
requirement.

## Fallback to a hardened permanent fork

Option B replaces Option A when upstream will not take the work. Trigger:
**a patch area's offer sits unreviewed for 90 days, or upstream explicitly
declines it**. Then that area stops being a "carry waiting on upstream" and
becomes a permanent fork feature, and the fork hardening already built (own
CI, scanning, runbooks — the bucket-A layer) is the support model for it.

Record the trigger event here when it happens, so the next person reading
this page knows which areas are permanently ours.

## Staffing

The current de-facto model is: the hive's scanner lane fixes fork problems
reactively as they surface in quorum's tracker, and maintainers review.
That is what Option A reduces the need for; it does not remove it — bucket A
alone still needs an owner. Whether to dedicate staffing to the fork beyond
the reactive model is a maintainer decision, deliberately left open here
([#206](https://github.com/hivecommons/quorum/issues/206) asks it; this page
does not answer it).

## Keeping this page true

Re-take the snapshot when the numbers above drift (the counts are cheap to
reproduce with the commands given), and update the inventory whenever an
upstream offer merges or a fallback trigger fires. This page is wrong the
moment it is not re-checked; treat a stale snapshot as a bug in this file.
