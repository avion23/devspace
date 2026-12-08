/** Maximum internal tool calls permitted inside one Code Mode script. */
export const MAX_CODE_MODE_CALLS = 128;

/** Maximum concurrent internal tool calls executing inside one Code Mode script. */
export const MAX_CODE_MODE_CONCURRENT_CALLS = 8;

/** QuickJS WASM sandbox memory ceiling per script execution (256 MiB). */
export const SANDBOX_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/** Runs at most `max` tasks at once; a finishing task hands its slot straight to the next waiter. */
export function concurrencyLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new RangeError(`Concurrency limit must be a positive integer; received ${max}.`);
  }

  let active = 0;
  const waiters: Array<() => void> = [];

  return async (task) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiters.push(resolve));

    try {
      return await task();
    } finally {
      const next = waiters.shift();

      if (next) next();
      else active--;
    }
  };
}

/**
 * Per-script admission gate shared by `query` and `execute`: rejects the call that would
 * exceed `MAX_CODE_MODE_CALLS`, queues beyond `MAX_CODE_MODE_CONCURRENT_CALLS`, and refuses
 * to start a queued call once the script's `signal` has aborted.
 */
export function codeModeCallGate(signal: AbortSignal): <T>(task: () => Promise<T>) => Promise<T> {
  const limit = concurrencyLimiter(MAX_CODE_MODE_CONCURRENT_CALLS);
  let calls = 0;

  return async (task) => {
    if (++calls > MAX_CODE_MODE_CALLS) {
      throw new Error(`Code Mode limit exceeded: ${MAX_CODE_MODE_CALLS} tool calls per script.`);
    }

    return limit(async () => {
      if (signal.aborted) throw new Error("Code execution cancelled.");

      return task();
    });
  };
}
