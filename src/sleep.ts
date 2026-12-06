/** Resolves after `ms` milliseconds; the one timer-backed delay the adapters and transcriber share. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolves when `work` settles or after `ms` milliseconds, whichever comes first. The timer is
 * always cleared, so a settled race leaves nothing keeping the event loop alive. `work` itself is
 * not cancelled and a rejection of it is the caller's to handle.
 */
export async function waitUpTo(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((r) => {
        timer = setTimeout(r, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
