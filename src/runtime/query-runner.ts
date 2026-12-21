import type { CodemodeResult } from "@earendil-works/pi-codemode";
import { AdmissionGate, AdmissionRejectedError, codeModeCallGate, SANDBOX_MEMORY_LIMIT_BYTES, type AdmissionSnapshot } from "../core/concurrency.js";
import { DEFAULT_YIELD_MS, MAX_YIELD_MS, resolveYieldMs, settleWithin } from "../core/wait-window.js";
import { optionalFields, type WireInput } from "../json-value.js";
import { LOCAL_CALLER_ID } from "../process-sessions.js";
import type { CodeModeRegistry } from "./code-registry.js";
import { annotateScriptError } from "./quickjs-error-hint.js";
import { loadCachedCodemodeRuntime } from "./quickjs-wasm.js";

/** Each running query holds a sandbox with its own 256 MiB heap allowance, like a running `execute` script. */
export const MAX_RUNNING_QUERIES = 8;

/**
 * Queries allowed to wait for a sandbox. A waiter costs no sandbox and is bounded by its own
 * timeout; beyond this the caller is told to retry instead of joining an ever-longer line.
 */
export const MAX_QUEUED_QUERIES = 32;

/** Grace window to drain abortable inner tool calls after a query finishes or aborts before releasing its slot. */
export const QUERY_DRAIN_GRACE_MS = 250;

/** Options configuring bounded execution timeouts for `QueryRunner`. */
export interface QueryRunnerOptions {
  defaultYieldMs?: number;
  maxYieldMs?: number;
}

/** Result returned synchronously by a read-only `query` script. */
export interface QueryResult {
  status: "completed" | "failed";
  result?: WireInput;
  output?: string[];
  error?: string;
  calls?: CodemodeResult["calls"];
}

/**
 * Executes short-lived, strictly read-only JavaScript queries against
 * `CodeModeRegistry.queryTools`. A query owns one sandbox for the duration of the call
 * and leaves nothing behind: no job handle, no background state.
 */
export class QueryRunner {
  /** Timeout applied when a query names none, in milliseconds; published in the `query` schema. */
  readonly defaultTimeoutMs: number;
  private readonly maxYieldMs: number;
  private readonly admission = new AdmissionGate(MAX_RUNNING_QUERIES, MAX_QUEUED_QUERIES);

  constructor(options: QueryRunnerOptions = {}) {
    this.maxYieldMs = options.maxYieldMs ?? MAX_YIELD_MS;
    this.defaultTimeoutMs = options.defaultYieldMs ?? Math.min(DEFAULT_YIELD_MS, this.maxYieldMs);

    if (
      !Number.isFinite(this.maxYieldMs)
      || this.maxYieldMs < 1
      || !Number.isFinite(this.defaultTimeoutMs)
      || this.defaultTimeoutMs < 1
      || this.defaultTimeoutMs > this.maxYieldMs
    ) {
      throw new Error("Query timeout bounds must satisfy 1 <= defaultYieldMs <= maxYieldMs.");
    }
  }

  /** Sandboxes in use and queries waiting for one, for observers; reading it changes nothing. */
  admissionSnapshot(): AdmissionSnapshot {
    return this.admission.snapshot();
  }

  /**
   * Run one strictly read-only JavaScript script inside a bounded WASM sandbox. The timeout is a
   * single deadline over the whole call: time spent waiting for a sandbox counts against it, and
   * when it passes, or the caller's `signal` aborts, the query leaves the queue or stops its
   * script and in-flight tool calls at once.
   */
  async run(
    registry: CodeModeRegistry,
    workspaceId: string,
    code: string,
    options: { yieldTimeMs?: number; callerId?: string; signal?: AbortSignal } = {},
  ): Promise<QueryResult> {
    // A query cannot yield a handle, so its window is a hard timeout and must be at least 1 ms.
    const timeoutMs = Math.max(1, resolveYieldMs(options.yieldTimeMs, this.defaultTimeoutMs, this.maxYieldMs));

    if (options.signal?.aborted) return { status: "failed", error: QUERY_ABORTED_MESSAGE };

    const startedAt = performance.now();
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    const deadline = setTimeout(() => controller.abort(), timeoutMs);
    let release: (() => void) | undefined;
    let sandbox: { close(): Promise<void> } | undefined;
    const inFlight = new Set<Promise<void>>();

    options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      release = await this.admission.acquire(controller.signal);
      // Admitted: from here the sandbox enforces what is left of the deadline and reports it itself.
      clearTimeout(deadline);

      const { CodemodeSandbox, wasm } = await loadCachedCodemodeRuntime();
      const gate = codeModeCallGate(controller.signal);

      const tools = registry.queryTools(workspaceId, options.callerId ?? LOCAL_CALLER_ID).map((tool) => ({
        ...tool,
        execute: (args: WireInput, context: Parameters<typeof tool.execute>[1]) => {
          const toolSignal = AbortSignal.any([context.signal, controller.signal]);
          const call = gate(async () => tool.execute(args, { ...context, signal: toolSignal }));

          const tracked: Promise<void> = call.then(
            () => undefined,
            () => undefined,
          ).finally(() => {
            inFlight.delete(tracked);
          });

          inFlight.add(tracked);

          return call;
        },
      }));

      const querySandbox = new CodemodeSandbox({
        tools,
        globals: [registry.searchToolsGlobal("query")],
        wasm,
        // The sandbox gets what is left of the deadline, so queueing never extends the call.
        timeoutMs: Math.max(1, Math.ceil(timeoutMs - (performance.now() - startedAt))),
        memoryLimitBytes: SANDBOX_MEMORY_LIMIT_BYTES,
      });

      sandbox = querySandbox;

      const outcome = await querySandbox.execute(code, { signal: controller.signal });
      const output: string[] = [];

      for (const item of outcome.output) {
        if (item.type === "text") output.push(item.text);
      }

      if (outcome.ok) {
        return {
          status: "completed",
          ...optionalFields(outcome.value !== undefined ? { result: outcome.value } : undefined),
          output,
          calls: outcome.calls,
        };
      }

      return {
        status: "failed",
        output,
        error: annotateScriptError(outcome.error.message),
        calls: outcome.calls,
      };
    } catch (error) {
      if (error instanceof AdmissionRejectedError) {
        return { status: "failed", error: admissionFailureMessage(error, options.signal?.aborted === true, timeoutMs) };
      }

      return {
        status: "failed",
        error: annotateScriptError(error instanceof Error ? error.message : String(error)),
      };
    } finally {
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", onCallerAbort);
      // Abort before closing so tool calls still in flight stop instead of outliving the sandbox.
      controller.abort();

      try {
        await sandbox?.close();
      } finally {
        try {
          if (inFlight.size > 0) {
            await settleWithin(Promise.allSettled(inFlight), QUERY_DRAIN_GRACE_MS);
          }
        } finally {
          release?.();
        }
      }
    }
  }
}

const QUERY_ABORTED_MESSAGE = "Query execution aborted.";

function admissionFailureMessage(error: AdmissionRejectedError, callerAborted: boolean, timeoutMs: number): string {
  switch (error.reason) {
    case "queue_full":
      return `DevSpace is already running ${MAX_RUNNING_QUERIES} queries with ${MAX_QUEUED_QUERIES} more waiting. Retry shortly, and batch lookups into one query script.`;
    case "aborted":
      return callerAborted
        ? QUERY_ABORTED_MESSAGE
        : `Query timed out after ${timeoutMs} ms waiting for one of ${MAX_RUNNING_QUERIES} query slots. Retry shortly.`;
  }
}
