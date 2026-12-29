# Vexa fork strategy

Meet, Teams and Zoom — three of quorum's four platforms — run on
[hivecommons/vexa](https://github.com/hivecommons/vexa), a fork of
[Vexa-ai/vexa](https://github.com/Vexa-ai/vexa) that carried patches on top of
a daily upstream sync until upstream merged its 1.0 restructure into `main`
([Vexa-ai/vexa#2137](https://github.com/Vexa-ai/vexa/pull/2137)). The sync has
been paused since 2026-12-27
([hivecommons/vexa#109](https://github.com/hivecommons/vexa/pull/109), decided
in [hivecommons/hive#27368](https://github.com/hivecommons/hive/issues/27368)),
and the fork follows the pre-1.0 line until a port onto upstream's 1.0 tree
lands ([hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483),
open). This page records the fork's long-term direction decided in
[#206](https://github.com/hivecommons/quorum/issues/206) — **shrink the carry
by offering patches upstream, keep only the hive-specific build and CI layer,
and harden the fork as a first-class project only if upstream does not take the
patches** — and, since [#438](https://github.com/hivecommons/quorum/issues/438),
how that direction executes with the sync gone: the upstreaming queue is folded
into the port.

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

### Re-sequencing: the queue is folded into the port (2026-12-29)

Decision taken by hive on [#438](https://github.com/hivecommons/quorum/issues/438)
(option A, the strategist's recommendation): the upstreaming queue no longer
runs as a standalone track ahead of the port.
[hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)'s
per-patch port-or-drop table doubles as the offer-or-carry decision, made
against the 1.0 tree where upstream actually is, and upstream offers are cut
fresh from the ported 1.0-based line — never from the pre-1.0 base this fork
carries, because this page's own rule (upstreaming starts from the current
diff) makes a pre-1.0 offer unusable against upstream's restructured tree. One
decision process over the carry also stops the queue and the port plan — two
trackers making the same offer-or-carry call over the same commits — drifting
apart.

The one offer class that does not depend on the base is a security dependency
floor (a lockfile-plus-floor bump survives any rebase): bucket D can still go
early, before the port, if maintainers want upstream users protected sooner —
deliberately left open, like the staffing question below. No upstream offer of
any kind is open, and the first one is gated outside this repository on the
rights path parked in
[hivecommons/hive#20809](https://github.com/hivecommons/hive/issues/20809):
upstream's contribution-rights regime puts hive-authored commits on the
employer/client-controlled path, which needs an organizational authorization on
file with upstream — an owner call. The 90-day fallback clock starts only when
an offer sits unreviewed, so it has not started.

## The carry today

Snapshot taken 2026-12-29 against upstream `main` at `a82aa498` (2026-12-27),
which has taken the 1.0 tree — 1.0 in
[Vexa-ai/vexa#2137](https://github.com/Vexa-ai/vexa/pull/2137) (2026-12-26),
1.0.2 in [Vexa-ai/vexa#2139](https://github.com/Vexa-ai/vexa/pull/2139)
(2026-12-27). The fork no longer tracks upstream `main`: the daily sync is
paused, and the last synced point — the merge base — is `bbbf71c` on upstream's
0.13 line. From there the fork is **3184 commits behind** upstream (the 1.0
restructure; the sync's next run was an unresolvable conflict across ~200
files, [hivecommons/vexa#105](https://github.com/hivecommons/vexa/pull/105))
and **135 commits ahead** (122 non-merge). The carry — the diff from the merge
base, at fork `main` `726464e` (2026-12-29) — is **305 files, +13,345 / −5,044
lines**:

| Area                                          | Files | What diverges                                                       |
| --------------------------------------------- | ----- | ------------------------------------------------------------------- |
| `core/`                                       | 179   | meetings (bot, gateway, meeting-api): the product patches below     |
| `.github/`                                    | 39    | added `quorum-*` workflows and tooling; upstream workflows kept out |
| `docs/`, `runbooks/`                          | 41    | fork runbooks (sync, rollback) plus doc fixes in upstream trees     |
| `deploy/`                                     | 15    | helm readiness probes and image references for the fork's images    |
| `clients/`, `services/`, `scripts/`, `tools/` | 22    | tests, lockfile pins, small fixes                                   |
| remaining trees and root files                | 9     | `security/`, `sdks/`, `packages/`, `behavior/` and root files       |

`core/` no longer exists upstream: the 1.0 restructure moved it to `meetings/`
(per upstream's `shared/docs/moved-paths.md`), which is why what follows is a
port and not a merge.

Reproduce the numbers:

```sh
git fetch upstream
git rev-list --left-right --count main...upstream/main   # 135  3184
git diff --stat $(git merge-base main upstream/main)...main
```

What each changed file becomes on the 1.0 line — port, drop, or re-check
against upstream's own implementation — is decided patch by patch in
[hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)'s
port-or-drop table (measured at fork `3bc8c56`, 2026-12-27: 133 of the changed
files map to a new path through upstream's moved-paths table, 39 sit in parts
upstream removed — `core/signals`, `core/flows`, `clients/terminal` — and 54
are fork-added). The port starts only when upstream publishes stable `v1.0.0`:
it has published `v1.0.0-rc.1`, and the decision
([hivecommons/hive#27368](https://github.com/hivecommons/hive/issues/27368)) is
to port onto the stable tag, never the release candidate.

The 2026-12-22 snapshot this page carried before ("0 behind, 101 ahead, 250
files, +11,924 / −4,960" against upstream `6b26f7b92`) described the synced
world the strategy was decided in and is superseded by this one;
[vexa-compatibility.md](vexa-compatibility.md)'s route verification was taken
against it and says so.

## Inventory of the carry

Fork pull-request numbers below are
[hivecommons/vexa](https://github.com/hivecommons/vexa) PRs, not quorum PRs.
The buckets are the inventory of the pre-1.0 carry — 101 commits when the sync
still ran, 135 now — kept as the record of what each patch is. Which of them
survive on the 1.0 line is
[hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)'s
per-patch table, which supersedes the buckets as the working queue.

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

**Caveat — upstream has converged on part of this.** Upstream `main` has had
its own `POST /bots/{platform}/{native_meeting_id}/speak`
(`core/gateway/services/gateway/src/gateway/app.py`, pre-1.0 tree) and an
`acts.v1` `chat_send` delivery ledger
(`core/meetings/services/meeting-api/src/meeting_api/chat_delivery.py`), so the
early fork patches #2 and #3 are partially superseded. Upstreaming must start
from the **current diff**, not from the commit history: for each area, check
what upstream's implementation now covers, and offer only the remaining delta
(as of the 2026-12-22 snapshot the fork still carried its own
`listening-tone.ts`, `tts-playback.ts`, Teams chat/audio work in
`core/meetings/services/bot/`, and gateway contract changes). On the 1.0 tree
upstream serves POST/DELETE speak and the chat routes natively
(`meetings/gateway/vexa_gateway/routing/routes/meetings.py`) — the per-patch
verdicts, including the one fork route with no upstream equivalent
(`GET .../speak/{request_id}`), are
[hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)'s
table.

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
advisory upstream still ships. On the 1.0 line the port drops these floors —
they floor the 0.13 dependency set — and re-runs the fork's scan gates against
1.0's own set, re-applying only the findings that still fire
([hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)).

### E. Docs and test hygiene in upstream trees — upstreaming candidates (~15 commits)

Broken relative links (#28), README folder inventories (#30, #85), stale doc
claims (#27, #29, #31, #81), neutral test fixtures (#37), and test coverage
for extension rendering, npm-locks, changelog-collect, signals guards and SSE
framing (#22, #23, #25, #59, #80, #84, #88).

## Upstreaming, re-sequenced against the port

The [#206](https://github.com/hivecommons/quorum/issues/206) queue — D
security floors first, then E docs/test hygiene, C robustness, B bot behaviour
— assumed the daily sync: an offer that merged upstream collapsed out of the
fork at the next sync run, and that collapse was the mechanism by which the
carry shrank. The sync is gone
([hivecommons/vexa#109](https://github.com/hivecommons/vexa/pull/109)), so the
queue runs folded into the port
([hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483),
decided in [#438](https://github.com/hivecommons/quorum/issues/438)):

1. **The port is the queue.** Each row of #27483's per-patch table is the
   offer-or-carry decision: a PORT row is a carry that survives on the 1.0
   line, a DROP row a carry that ends there, a RE-CHECK row a diff against
   upstream 1.0's own implementation of the same behaviour.
2. **Offers are cut fresh from the ported 1.0-based line** (#27483 step 4),
   never from the pre-1.0 base — the branches
   [hivecommons/hive#20809](https://github.com/hivecommons/hive/issues/20809)
   refers to were cut from the old tree and are dead. The value-over-effort
   order the queue recorded (floors cheapest, bot behaviour largest) still
   ranks offers within the ported line.
3. **A merged offer collapses nothing by itself any more.** It simply never
   becomes a PORT row — upstream already has the change — so the carry shrinks
   when the port branch is cut, and keeps shrinking once the daily sync
   resumes after the port (#27483 step 5; with the fork's `main` back on the
   1.0 line the merge should be small again).

Zoom meeting chat needs no row in that table and no carry. The pre-1.0 fork has
no Zoom chat sender, upstream's 1.0 tree does, so the port brings it with the
base ([#468](https://github.com/hivecommons/quorum/issues/468), recorded in
[roadmap.md](roadmap.md#the-two-chat-gaps-on-vexa)). What the port has to show
for it is a line confirmed in a live Zoom meeting.

Each offer remains a normal upstream contribution from the fork's contributors;
it needs no coordination from quorum beyond this page. The first offer of any
kind waits on the rights path parked in
[hivecommons/hive#20809](https://github.com/hivecommons/hive/issues/20809)
(upstream's contribution-rights regime needs an organizational authorization
for hive-authored commits — an owner call), and whether a bucket-D floor bump
goes early, ahead of the port, is left to maintainers as recorded above.

Bucket B's speak and Teams-chat patches are also what a standalone consumer
still needs the fork for ([vexa-compatibility.md](vexa-compatibility.md)): the
port keeps them working on the fork's 1.0 line, and the offers cut from it are
what eventually make upstream serve them — at which point that page's table
reads "yes" everywhere and the fork stops being a standalone requirement.

## Fallback to a hardened permanent fork

Option B replaces Option A when upstream will not take the work. Trigger:
**a patch area's offer sits unreviewed for 90 days, or upstream explicitly
declines it**. The clock starts when the area's first offer is opened on the
1.0-based line; no offer is open, so no clock is running. Then that area stops
being a "carry waiting on upstream" and becomes a permanent fork feature, and
the fork hardening already built (own CI, scanning, runbooks — the bucket-A
layer) is the support model for it.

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
reproduce with the commands given) — with the sync paused, "behind" grows with
every upstream commit and "ahead" with every fork fix, so drift is now the
default. Also update this page when upstream publishes stable `v1.0.0` (the
port's start gun), when the port lands or the sync resumes
([hivecommons/hive#27483](https://github.com/hivecommons/hive/issues/27483)),
and whenever an upstream offer merges or a fallback trigger fires. This page
is wrong the moment it is not re-checked; treat a stale snapshot as a bug in
this file.
