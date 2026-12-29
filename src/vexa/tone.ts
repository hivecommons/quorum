import type { Logger } from "../log.js";
import type { Metrics } from "../metrics.js";

/**
 * Sends the listening tone to the bot and counts the outcome: `played` once the bot accepted the
 * request (it may still drop the tone itself when its audio is busy, which it does not report),
 * `dropped` when the request failed. Never throws.
 */
export async function sendListeningTone(
  opts: { log: Logger; metrics?: Metrics | undefined },
  send: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await send();
  } catch (err) {
    opts.metrics?.sayTone("vexa", "dropped");
    opts.log.warn("listening tone not sent", { error: String(err) });
    return false;
  }
  opts.metrics?.sayTone("vexa", "played");
  return true;
}
