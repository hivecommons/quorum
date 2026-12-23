import type { Config } from "./config.js";

/**
 * The named contract features `GET /healthz` reports under `capabilities`, so an out-of-repo
 * consumer (the companion, a second MCP client) feature-detects instead of hand-maintaining a
 * version table that goes silently false (#221). A key is present exactly when this build ships
 * the feature; the value says whether it is effective in this process, because the feature is
 * gated by an env var on quorum's side and trying the surface would only read the refusal.
 *
 * Only features a consumer cannot discover any other way are listed: the tool list is already
 * named by `tools/list`, and additive response fields are carried by the responses themselves
 * (a consumer that predates them ignores them). A feature that is not config-gated is therefore
 * never a capability. docs/contract.md's capability table is held to this list by
 * test/capabilities-docs.test.ts, the way the tool lists are held to TOOLS.
 */
export const CAPABILITIES = ["barge_in", "text_segments"] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** The capabilities object /healthz serves: one entry per CAPABILITIES, from the config. */
export function contractCapabilities(config: Config): Record<Capability, boolean> {
  return {
    barge_in: config.bargeIn,
    text_segments: config.companionTextSegments,
  };
}
