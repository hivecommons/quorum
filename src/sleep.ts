/** Resolves after `ms` milliseconds; the one timer-backed delay the adapters and transcriber share. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
