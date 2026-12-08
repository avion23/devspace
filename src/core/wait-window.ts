/** Default time one MCP call holds before returning a still-running handle. */
export const DEFAULT_YIELD_MS = 50_000;

/** Longest time one MCP call may hold; stays under the ~60 s HTTP ceiling of remote hosts. */
export const MAX_YIELD_MS = 55_000;

/**
 * Resolves a caller-supplied yield window in milliseconds: `fallbackMs` when omitted,
 * otherwise the floored value capped at `maximumMs`. Negative or non-finite input fails fast.
 */
export function resolveYieldMs(requestedMs: number | undefined, fallbackMs: number, maximumMs: number): number {
  if (requestedMs === undefined) return fallbackMs;

  if (!Number.isFinite(requestedMs) || requestedMs < 0) {
    throw new RangeError(`yield_time_ms must be a non-negative finite number of milliseconds; received ${requestedMs}.`);
  }

  return Math.min(Math.floor(requestedMs), maximumMs);
}

/**
 * Resolves when `settled` settles, `ms` elapses, or `signal` aborts, whichever is first.
 * Owns its timer and abort listener: both are released on every exit path.
 */
export async function settleWithin<T>(settled: Promise<T>, ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const racers: Array<Promise<T | void>> = [
    settled,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ];

  if (signal) {
    racers.push(new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    }));
  }

  try {
    await Promise.race(racers);
  } finally {
    clearTimeout(timer);

    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
