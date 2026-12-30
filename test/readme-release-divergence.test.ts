import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The README's "ahead of release vX" note is the single source for the main↔release delta: its
 * `/metrics` bullet enumerates every series src/metrics.ts serves that the release bundle does
 * not. #524 added `quorum_vexa_resync_failures_total` and left the list incomplete 84 minutes
 * after #526 wrote it (#531), so a standalone operator building a scraper from the runbook's
 * signal table got a silently empty series. This check holds the bullet equal to the series
 * main serves beyond the release, so a pull request that registers a new series cannot leave
 * the note silently out of date again.
 *
 * The release baseline is frozen below rather than read from the tag: CI checks the repo out
 * without tags. When the note is rewritten for the next release, replace RELEASE and
 * RELEASE_SERIES with that tag's series in the same change.
 */

const RELEASE = "v0.8.0";

// Every `quorum_*` name src/metrics.ts carried at tag v0.8.0.
const RELEASE_SERIES = new Set([
  "quorum_adapter_connected",
  "quorum_audio_denoiser_fallback_total",
  "quorum_audio_packets_dropped_total",
  "quorum_build_info",
  "quorum_companion_outbox_lines_evicted_total",
  "quorum_companion_requests_rejected_total",
  "quorum_companion_vad_dropped_total",
  "quorum_discord_voice_failures_total",
  "quorum_discord_voice_rejoins_total",
  "quorum_http_unauthorized_total",
  "quorum_mcp_requests_rejected_total",
  "quorum_meetings",
  "quorum_process_start_time_seconds",
  "quorum_say_delivery_failures_total",
  "quorum_sse_clients",
  "quorum_sse_events_sent_total",
  "quorum_tool_call_duration_seconds",
  "quorum_tool_calls_total",
  "quorum_transcript_segments_dropped_total",
  "quorum_upstream_duration_seconds",
  "quorum_upstream_requests_total",
  "quorum_vexa_ws_events_total",
]);

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

// The note is the blockquote starting "**This README describes `main`, which is ahead of release
// vX**"; its lines all carry a "> " prefix.
const readme = read("README.md");
const noteLines = (() => {
  const lines = readme.split("\n");
  const start = lines.findIndex((line) =>
    line.startsWith("> **This README describes `main`, which is ahead of release "),
  );
  if (start === -1) return [];
  const note: string[] = [];
  for (const line of lines.slice(start)) {
    if (line.startsWith("> ") || line === ">") note.push(line);
    else break;
  }
  return note;
})();

const headSeries = new Set(read("src/metrics.ts").match(/quorum_[a-z0-9_]+/g) ?? []);
const seriesBeyondRelease = [...headSeries].filter((name) => !RELEASE_SERIES.has(name)).sort();
const metricsBullet = noteLines.find((line) => line.startsWith("> - `/metrics`:")) ?? "";
const noteSeries = new Set(metricsBullet.match(/quorum_[a-z0-9_]+/g) ?? []);

describe("README release-divergence note against src/metrics.ts", () => {
  it("names the release the frozen baseline is taken at", () => {
    if (noteLines.length === 0) return; // no note: nothing to keep in sync
    const named = noteLines[0]?.match(/ahead of release (v[\d.]+)\*\*/)?.[1];
    expect(
      named,
      `the note names release ${RELEASE}, matching this test's frozen baseline; rewrite both together when the note moves to the next release`,
    ).toBe(RELEASE);
  });

  it("lists every series main serves beyond the release, and nothing else", () => {
    expect(seriesBeyondRelease.length, "src/metrics.ts serves no series at all").toBeGreaterThan(0);
    const missing = seriesBeyondRelease.filter((name) => !noteSeries.has(name));
    expect(
      missing,
      `series src/metrics.ts serves beyond ${RELEASE} that the note's /metrics bullet does not list (the #531 class): add them to the bullet`,
    ).toEqual([]);
    const stale = [...noteSeries].filter((name) => !headSeries.has(name)).sort();
    expect(
      stale,
      "series the note lists that src/metrics.ts no longer serves: drop them from the bullet",
    ).toEqual([]);
  });

  it("exists while main serves series the release lacks", () => {
    if (seriesBeyondRelease.length === 0) return; // main matches the frozen release: no note owed
    expect(
      noteLines.length,
      `main serves ${seriesBeyondRelease.length} series beyond ${RELEASE} but the README has no "ahead of release" note; a scraper built on the signal table cannot know they are missing (the #525 class)`,
    ).toBeGreaterThan(0);
  });
});
