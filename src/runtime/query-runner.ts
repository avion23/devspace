import type { CodemodeResult } from "@earendil-works/pi-codemode";
import { codeModeCallGate, SANDBOX_MEMORY_LIMIT_BYTES } from "../core/concurrency.js";
import { DEFAULT_YIELD_MS, MAX_YIELD_MS, resolveYieldMs } from "../core/wait-window.js";
import { optionalFields, type WireInput } from "../json-value.js";
import { LOCAL_CALLER_ID } from "../process-sessions.js";
import type { CodeModeRegistry } from "./code-registry.js";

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

  /** Run one strictly read-only JavaScript script inside a bounded WASM sandbox, aborting it at the timeout. */
  async run(
    registry: CodeModeRegistry,
    workspaceId: string,
    code: string,
    options: { yieldTimeMs?: number; callerId?: string; signal?: AbortSignal } = {},
  ): Promise<QueryResult> {
    // A query cannot yield a handle, so its window is a hard timeout and must be at least 1 ms.
    const timeoutMs = Math.max(1, resolveYieldMs(options.yieldTimeMs, this.defaultTimeoutMs, this.maxYieldMs));

    if (options.signal?.aborted) {
      return { status: "failed", error: "Query execution aborted." };
    }

    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    let sandbox: { close(): Promise<void> } | undefined;

    options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const { CodemodeSandbox } = await import("@earendil-works/pi-codemode");
      const gate = codeModeCallGate(controller.signal);

      const tools = registry.queryTools(workspaceId, options.callerId ?? LOCAL_CALLER_ID).map((tool) => ({
        ...tool,
        execute: (args: WireInput, context: Parameters<typeof tool.execute>[1]) => gate(async () => tool.execute(args, context)),
      }));

      const querySandbox = new CodemodeSandbox({
        tools,
        timeoutMs,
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
        error: outcome.error.message,
        calls: outcome.calls,
      };
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      options.signal?.removeEventListener("abort", onCallerAbort);
      // Abort before closing so tool calls still in flight stop instead of outliving the sandbox.
      controller.abort();
      await sandbox?.close();
    }
  }
}
