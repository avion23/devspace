import type { CodemodeResult } from "@earendil-works/pi-codemode";
import {
  DEFAULT_CODE_MODE_YIELD_MS,
  MAX_CODE_MODE_YIELD_MS,
} from "../code-mode-executions.js";
import {
  concurrencyLimiter,
  MAX_CODE_MODE_CALLS,
  MAX_CODE_MODE_CONCURRENT_CALLS,
  SANDBOX_MEMORY_LIMIT_BYTES,
} from "../core/concurrency.js";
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

function clampQueryTimeout(yieldTimeMs: number | undefined, fallback: number, maximum: number): number {
  if (yieldTimeMs === undefined) return fallback;

  if (!Number.isFinite(yieldTimeMs) || yieldTimeMs < 0) {
    throw new Error("Query timeout limit must be non-negative.");
  }

  return Math.max(1, Math.min(Math.floor(yieldTimeMs), maximum));
}

/**
 * Executes short-lived, strictly read-only JavaScript queries against
 * `CodeModeRegistry.queryTools` without exposing mutating tools or spawning
 * background execution state.
 */
export class QueryRunner {
  private readonly defaultYieldMs: number;
  private readonly maxYieldMs: number;

  constructor(options: QueryRunnerOptions = {}) {
    this.maxYieldMs = options.maxYieldMs ?? MAX_CODE_MODE_YIELD_MS;
    this.defaultYieldMs = options.defaultYieldMs ?? Math.min(DEFAULT_CODE_MODE_YIELD_MS, this.maxYieldMs);

    if (
      !Number.isFinite(this.maxYieldMs)
      || this.maxYieldMs < 1
      || !Number.isFinite(this.defaultYieldMs)
      || this.defaultYieldMs < 1
      || this.defaultYieldMs > this.maxYieldMs
    ) {
      throw new Error("Query timeout bounds must satisfy 1 <= defaultYieldMs <= maxYieldMs.");
    }
  }

  /** Run one strictly read-only JavaScript script inside a bounded WASM sandbox. */
  async run(
    registry: CodeModeRegistry,
    workspaceId: string,
    code: string,
    options: { yieldTimeMs?: number; callerId?: string; signal?: AbortSignal } = {},
  ): Promise<QueryResult> {
    const callerId = options.callerId ?? LOCAL_CALLER_ID;
    const timeoutMs = clampQueryTimeout(options.yieldTimeMs, this.defaultYieldMs, this.maxYieldMs);
    const controller = new AbortController();

    if (options.signal?.aborted) {
      return {
        status: "failed",
        error: "Query execution aborted.",
      };
    }

    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    const { CodemodeSandbox } = await import("@earendil-works/pi-codemode");

    let calls = 0;
    const limit = concurrencyLimiter(MAX_CODE_MODE_CONCURRENT_CALLS);

    const tools = registry.queryTools(workspaceId, callerId).map((tool) => ({
      ...tool,
      execute: async (args: WireInput, context: Parameters<typeof tool.execute>[1]) => {
        if (++calls > MAX_CODE_MODE_CALLS) {
          throw new Error(`Query call limit exceeded: ${MAX_CODE_MODE_CALLS} tool calls.`);
        }

        return limit(async () => {
          if (controller.signal.aborted) {
            throw new Error("Query execution aborted.");
          }

          return tool.execute(args, context);
        });
      },
    }));

    const sandbox = new CodemodeSandbox({
      tools,
      timeoutMs,
      memoryLimitBytes: SANDBOX_MEMORY_LIMIT_BYTES,
    });

    try {
      const outcome = await sandbox.execute(code, { signal: controller.signal });
      const output: string[] = [];

      for (const item of outcome.output) {
        if (item.type === "text") {
          output.push(item.text);
        }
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
      controller.abort();
      await sandbox.close();
    }
  }
}
