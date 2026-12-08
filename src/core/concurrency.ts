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

/** Why an `AdmissionGate` turned a caller away instead of admitting it. */
export class AdmissionRejectedError extends Error {
  constructor(readonly reason: "queue_full" | "aborted", message: string) {
    super(message);
    this.name = "AdmissionRejectedError";
  }
}

/** Occupancy of an `AdmissionGate`, plus how many callers it has turned away because its queue was full. */
export interface AdmissionSnapshot {
  readonly active: number;
  readonly queued: number;
  readonly rejected: number;
}

/**
 * Bounded admission for a scarce resource: at most `maxActive` holders, at most `maxQueued`
 * waiters in arrival order. A full queue is backpressure, not buffering: the caller is rejected
 * at once and counted. A waiter whose `signal` aborts leaves the queue immediately, and one
 * that aborts in the same turn it is handed a slot passes the slot on, so an abandoned caller
 * never comes away holding one.
 */
export class AdmissionGate {
  private active = 0;
  private rejected = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxActive: number, private readonly maxQueued: number) {
    if (!Number.isSafeInteger(maxActive) || maxActive < 1 || !Number.isSafeInteger(maxQueued) || maxQueued < 0) {
      throw new RangeError(`Admission bounds must be integers with maxActive >= 1 and maxQueued >= 0; received ${maxActive}, ${maxQueued}.`);
    }
  }

  snapshot(): AdmissionSnapshot {
    return { active: this.active, queued: this.waiters.length, rejected: this.rejected };
  }

  /**
   * Resolves with the slot's release function, which is idempotent and hands the slot straight
   * to the next waiter. Rejects with `AdmissionRejectedError` when the queue is full or `signal`
   * aborts before a slot is free.
   */
  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw new AdmissionRejectedError("aborted", "Aborted before a slot was free.");

    if (this.active < this.maxActive) {
      this.active++;

      return this.releaser();
    }

    if (this.waiters.length >= this.maxQueued) {
      this.rejected++;

      throw new AdmissionRejectedError("queue_full", `All ${this.maxActive} slots are busy and ${this.maxQueued} callers are already waiting.`);
    }

    const release = await new Promise<() => void>((resolve, reject) => {
      const onAbort = (): void => {
        const position = this.waiters.indexOf(admit);

        if (position >= 0) this.waiters.splice(position, 1);

        reject(new AdmissionRejectedError("aborted", "Aborted before a slot was free."));
      };

      // The releasing holder transfers its slot: `active` stays unchanged across the hand-off.
      const admit = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve(this.releaser());
      };

      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(admit);
    });

    // The hand-off detaches the abort listener, so an abort that lands after it but before this
    // caller resumes went unseen: give the slot to the next waiter instead of to a caller that left.
    if (signal.aborted) {
      release();

      throw new AdmissionRejectedError("aborted", "Aborted before a slot was free.");
    }

    return release;
  }

  private releaser(): () => void {
    let held = true;

    return () => {
      if (!held) return;

      held = false;

      const next = this.waiters.shift();

      if (next) next();
      else this.active--;
    };
  }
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
