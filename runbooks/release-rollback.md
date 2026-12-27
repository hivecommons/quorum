# Runbook: rolling back a bad quorum release

A `v<version>` tag push runs `.github/workflows/release.yml`, which lints,
typechecks, tests, builds, smoke-tests on Linux (amd64 and arm64), and then
creates a GitHub release carrying `quorum.mjs` and `quorum.mjs.sha256`. Nothing
is published to npm. CI cannot catch everything (a real Vexa or Discord
interaction, a deployment-specific failure), so this covers a bad version that
has already been released.

## Who is affected

Anyone running the downloaded `quorum.mjs`, and every hive with meetings on:
the hive image carries its own pinned copy (the `hive-oke` deployment
included). A bad release can drop live meeting participation (join, speak,
transcript, `/events`), so treat it as user-impacting.

## Detect

- `GET /healthz` on the loopback port answers `{ ok, version, contract }`. It
  proves the process is up and which version runs; it does not check Vexa or
  Discord, so a healthy answer does not rule out a regression.
- `gh release list --repo hivecommons/quorum` shows what shipped.
- Check open issues for reports naming the new version.

## What an older bundle drops

A rollback removes features as well as the regression. Read the
[README at the target tag](https://github.com/hivecommons/quorum/blob/v0.7.5/README.md)
(swap in your tag) before you switch. Rolling back to v0.7.5 or earlier:

- **No join notice.** Participants are not told by quorum that an AI assistant
  joined, so tell them yourself in every meeting.
- **No `GET /readyz`.** A monitor pointed at it starts failing; move it to
  `/healthz` for the rollback, and remember that does not check Vexa or Discord.
- **No built-in metrics alerts.** The `metrics alert: …` warn lines stop, so
  silence in the log is not health. Scrape `/metrics`, or read it by hand
  ([meeting-degraded.md](meeting-degraded.md#read-the-signals)).
- **`QUORUM_TRANSCRIBE_MODEL` and `QUORUM_TTS_MODEL` are ignored.** It sends
  `whisper-1` and `tts-1`. A gateway that routes on `model` needs aliases for
  both names first, or transcription and speech fail.
- **`QUORUM_EGRESS_PROXY` is ignored.** Outbound connections are not sent through
  the proxy, and nothing reports it. Where they must go through it, do not rely
  on this bundle to do that.
- **`QUORUM_DISCORD_COMMAND_NAME` is ignored.** The Discord command is `/hive`.
- **No `QUORUM_MAX_MEETINGS` cap.**
- **No `meeting.schedule`, `schedule.list`, `schedule.cancel`, `meeting.list` or
  `chat.read`.** Pending scheduled joins do not survive the restart, so join
  those meetings by hand when they start.

## Contain

1. **Pin the last good bundle.** Download it and verify the checksum:
   ```sh
   curl -fsSLO https://github.com/hivecommons/quorum/releases/download/v<last-good>/quorum.mjs
   curl -fsSLO https://github.com/hivecommons/quorum/releases/download/v<last-good>/quorum.mjs.sha256
   sha256sum -c quorum.mjs.sha256
   ```
2. **Reinstall it** where the bad one runs (for example `/opt/quorum/quorum.mjs`)
   and restart the process. Keep `@snazzah/davey` installed next to it at the
   version that release's `package-lock.json` pins.
3. **Mark the bad release** so nobody downloads it by accident:
   ```sh
   gh release edit v<bad-version> --repo hivecommons/quorum --prerelease \
     --notes "Known issue: <short description>. Use v<last-good>."
   ```
4. **Do not delete the release or move its tag.** Consumers may have pinned the
   URL or checksum; deleting breaks them and a moved tag breaks reproducibility.

## Contain on a hive

A hive does not run a copy you installed. Its image carries the bundle at
`/usr/local/lib/quorum/quorum.mjs`, pinned by `QUORUM_VERSION` and
`QUORUM_SHA256` in hive's
[`src/Dockerfile`](https://github.com/hivecommons/hive/blob/HEAD/src/Dockerfile),
so a file replaced inside a running pod is lost when the pod is recreated.

- **One hive, now.** Put the verified last good `quorum.mjs` under
  `/data/.hive/quorum/` on the hive's persistent storage, with `@snazzah/davey`
  installed next to it as above — never in a general `/data` directory.
  `/data` is shared with the hive's agent UIDs and can be group-writable on a
  PVC, and the hive process runs `meetings.quorum.binary` handing the child
  the Discord bot token and the meeting service tokens, without checksumming
  an override the way the image pin does — so any UID that can replace the
  bundle can capture those tokens. `/data/.hive` is the image's owner-only
  directory (the entrypoint recreates it as the hive user, uid 1001, mode
  `0700`, on every boot — hive keeps its proxy CA key there for the same
  reason), and agent UIDs cannot write below it. An exec into the pod lands
  as root, so install there and then hand the directory to the hive user, or
  the hive process cannot read it:
  ```sh
  mkdir -p /data/.hive/quorum
  # copy the verified quorum.mjs in, and install @snazzah/davey next to it
  # at the version the release's package-lock.json pins
  chown -R 1001:node /data/.hive/quorum
  chmod 700 /data/.hive/quorum
  stat -c '%u %a' /data/.hive/quorum   # expect: 1001 700
  ```
  A directory that is group- or world-writable, or owned by any uid other
  than 1001, is not a safe placement. Set `meetings.quorum.binary` in
  `hive.yaml` to `/data/.hive/quorum/quorum.mjs` and restart the hive.
  `HIVE_MEETINGS_QUORUM_BINARY` overrides the same key, but an env var set by
  hand on a Deployment is lost when the Deployment is regenerated. The hive
  logs `[meetings] quorum supervisor started` with the `binary` it is running.
- **Every hive.** Open a PR on hivecommons/hive that moves `QUORUM_VERSION`
  and `QUORUM_SHA256` back to the last good release, and `QUORUM_DAVEY_VERSION`
  to the version that release's `package-lock.json` pins. It takes effect once
  each hive runs the rebuilt image.
- **Remove the override** once a hive runs an image with a good pin. While
  `meetings.quorum.binary` is set it wins over the image, so the hive would
  stay on the old bundle through later upgrades.

## Fix forward

1. Branch from `main`, fix the regression and add a regression test.
2. Bump `version` in `package.json` and `src/version.ts` and merge through the
   normal PR process.
3. Push tag `v<new-version>`. If the workflow fails before publishing, fix the
   cause and re-run it rather than re-tagging.

## After

- `curl` the running instance's `/healthz` and confirm `version` is the intended
  one, then run a real `meeting.join` against a test meeting.
- Record the rollback steps actually used in the issue or PR that tracked the fix.
