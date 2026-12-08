/** Maximum internal tool calls permitted inside one Code Mode script. */
export const MAX_CODE_MODE_CALLS = 128;

/** Maximum concurrent internal tool calls executing inside one Code Mode script. */
export const MAX_CODE_MODE_CONCURRENT_CALLS = 8;

/** QuickJS WASM sandbox memory ceiling per script execution (256 MiB). */
export const SANDBOX_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/** Runs at most `max` tasks at once; a finishing task hands its slot straight to the next waiter. */
export function concurrencyLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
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
