import { optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { randomUUID } from "node:crypto";
import type { CodemodeResult } from "@earendil-works/pi-codemode";
import { LOCAL_CALLER_ID, ProcessOwner, type ProcessSessionManager } from "./process-sessions.js";
import { formatExecutionHandle } from "./core/handles.js";
import type { CodeModeRegistry } from "./runtime/code-registry.js";
import { canTransition, transition, type TransitionTable } from "./fsm.js";

export const DEFAULT_CODE_MODE_YIELD_MS = 50_000;
export const DEFAULT_CODE_MODE_POLL_MS = 50_000;
export const MAX_CODE_MODE_YIELD_MS = 55_000;
export const MAX_SCRIPT_MS = 60 * 60_000;
export const MAX_CALLS = 128;
export const MAX_CONCURRENT_CALLS = 8;

// Each running script holds a worker with its own 256 MiB heap allowance.
export const MAX_RUNNING_EXECUTIONS = 8;
export const DEFAULT_COMPLETED_EXECUTION_TTL_MS = 60 * 60_000;
export const DEFAULT_MAX_COMPLETED_EXECUTIONS = 64;

export interface CodeModeExecutionsOptions {
  defaultExecYieldMs?: number;
  defaultPollYieldMs?: number;
  maxYieldMs?: number;
  maxScriptMs?: number;
  completedTtlMs?: number;
  maxCompletedExecutions?: number;
}

type Status = "running" | "completed" | "failed" | "cancelled";

export type ExecutionState = "running" | "cancelling" | "completed" | "failed" | "cancelled";

export type ExecutionEvent = "cancel" | "complete" | "fail" | "cancelled";

export const EXECUTION_TRANSITIONS: TransitionTable<ExecutionState, ExecutionEvent> = {
  running: { cancel: "cancelling", complete: "completed", fail: "failed", cancelled: "cancelled" },
  cancelling: { complete: "completed", fail: "failed", cancelled: "cancelled" },
  completed: {},
  failed: {},
  cancelled: {},
};

export type CodeModeManagerState = "open" | "closed";

export type CodeModeManagerEvent = "close";

export const CODE_MODE_MANAGER_TRANSITIONS: TransitionTable<CodeModeManagerState, CodeModeManagerEvent> = {
  open: { close: "closed" },
  closed: {},
};

interface Execution {
  id: string;
  workspaceId: string;
  callerId: string;
  state: ExecutionState;
  controller: AbortController;
  processes: ProcessOwner;
  done: Promise<void>;
  stopPromise?: Promise<void>;
  result?: CodemodeResult;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  cleanupTimer?: NodeJS.Timeout;
}

export interface ExecutionSnapshot {
  execution_id: string;
  running: boolean;
  status: Status;
  result?: unknown;
  output?: string[];
  error?: string;
  calls?: CodemodeResult["calls"];
}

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

function yieldWindow(ms: number | undefined, fallback: number, maximum: number): number {
  if (ms === undefined) return fallback;

  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error("Duration limits must be non-negative.");
  }

  return Math.min(Math.floor(ms), maximum);
}

export class CodeModeExecutions {
  private readonly executions = new Map<string, Execution>();
  private readonly completedIds = new Set<string>();
  private state: CodeModeManagerState = "open";
  private readonly defaultExecYieldMs: number;
  private readonly defaultPollYieldMs: number;
  private readonly maxYieldMs: number;
  private readonly maxScriptMs: number;
  private readonly completedTtlMs: number;
  private readonly maxCompletedExecutions: number;

  constructor(
    private readonly processes: ProcessSessionManager,
    options: CodeModeExecutionsOptions = {},
  ) {
    this.maxYieldMs = options.maxYieldMs ?? MAX_CODE_MODE_YIELD_MS;
    this.maxScriptMs = options.maxScriptMs ?? MAX_SCRIPT_MS;
    this.defaultExecYieldMs = options.defaultExecYieldMs ?? Math.min(DEFAULT_CODE_MODE_YIELD_MS, this.maxYieldMs);
    this.defaultPollYieldMs = options.defaultPollYieldMs ?? Math.min(DEFAULT_CODE_MODE_POLL_MS, this.maxYieldMs);

    if (
      !Number.isFinite(this.maxYieldMs) || this.maxYieldMs < 1
      || !Number.isFinite(this.maxScriptMs) || this.maxScriptMs < 1
      || !Number.isFinite(this.defaultExecYieldMs) || this.defaultExecYieldMs < 0 || this.defaultExecYieldMs > this.maxYieldMs
      || !Number.isFinite(this.defaultPollYieldMs) || this.defaultPollYieldMs < 0 || this.defaultPollYieldMs > this.maxYieldMs
    ) {
      throw new Error("Code Mode yield bounds must satisfy 0 <= defaultExecYieldMs, defaultPollYieldMs <= maxYieldMs and maxScriptMs >= 1.");
    }

    this.completedTtlMs = options.completedTtlMs ?? DEFAULT_COMPLETED_EXECUTION_TTL_MS;
    this.maxCompletedExecutions = options.maxCompletedExecutions ?? DEFAULT_MAX_COMPLETED_EXECUTIONS;
  }

  async start(
    registry: CodeModeRegistry,
    workspaceId: string,
    code: string,
    yieldTimeMs?: number,
    callerId = LOCAL_CALLER_ID,
  ): Promise<ExecutionSnapshot> {
    if (this.state !== "open") throw new Error("DevSpace is shutting down; Code Mode scripts can no longer start.");

    const yieldMs = yieldWindow(yieldTimeMs, this.defaultExecYieldMs, this.maxYieldMs);

    const running = [...this.executions.values()].filter(
      (execution) => execution.state === "running" || execution.state === "cancelling",
    ).length;

    if (running >= MAX_RUNNING_EXECUTIONS) {
      throw new Error(`DevSpace is already running ${MAX_RUNNING_EXECUTIONS} Code Mode scripts. Wait for one with wait or stop one with cancel, then retry.`);
    }

    const id = formatExecutionHandle(randomUUID());

    const execution: Execution = {
      id,
      workspaceId,
      callerId,
      state: "running",
      controller: new AbortController(),
      processes: new ProcessOwner(callerId),
      done: Promise.resolve(),
      startedAt: performance.now(),
    };

    this.executions.set(id, execution);
    execution.done = this.run(execution, registry, code);
    await this.wait(execution, yieldMs);

    return this.snapshot(execution);
  }

  async poll(
    workspaceId: string,
    id: string,
    yieldTimeMs?: number,
    callerId = LOCAL_CALLER_ID,
  ): Promise<ExecutionSnapshot> {
    const execution = this.get(workspaceId, id, callerId);
    const yieldMs = yieldWindow(yieldTimeMs, this.defaultPollYieldMs, this.maxYieldMs);
    await this.wait(execution, yieldMs);

    return this.snapshot(execution);
  }

  /** Lists active and retained execution snapshots owned by `callerId` in `workspaceId`. */
  list(workspaceId: string, callerId = LOCAL_CALLER_ID): ExecutionSnapshot[] {
    const snapshots: ExecutionSnapshot[] = [];

    for (const execution of this.executions.values()) {
      if (execution.workspaceId === workspaceId && execution.callerId === callerId) {
        snapshots.push(this.snapshot(execution));
      }
    }

    return snapshots;
  }

  /** Returns a read-only snapshot for one owned execution without mutating or advancing it. */
  getSnapshot(workspaceId: string, id: string, callerId = LOCAL_CALLER_ID): ExecutionSnapshot {
    return this.snapshot(this.get(workspaceId, id, callerId));
  }

  /** Waits for an execution to settle, timeout after `ms`, or stop waiting when `signal` aborts. */
  async waitUntil(
    workspaceId: string,
    id: string,
    ms: number,
    callerId = LOCAL_CALLER_ID,
    signal?: AbortSignal,
  ): Promise<ExecutionSnapshot> {
    const execution = this.get(workspaceId, id, callerId);
    const waitMs = yieldWindow(ms, this.defaultPollYieldMs, this.maxYieldMs);

    if ((execution.state === "running" || execution.state === "cancelling") && waitMs > 0 && !signal?.aborted) {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;

      try {
        const racers: Array<Promise<void>> = [
          execution.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
        ];

        if (signal) {
          racers.push(new Promise<void>((resolve) => {
            onAbort = () => resolve();
            signal.addEventListener("abort", onAbort, { once: true });
          }));
        }

        await Promise.race(racers);
      } finally {
        if (timer) clearTimeout(timer);

        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      }
    }

    return this.snapshot(execution);
  }

  /** Resolves once the script has stopped and every command it started has exited. */
  async cancel(workspaceId: string, id: string, callerId = LOCAL_CALLER_ID): Promise<ExecutionSnapshot> {
    const execution = this.get(workspaceId, id, callerId);

    if (execution.state === "running" || execution.state === "cancelling") {
      await this.stop(execution, "Execution cancelled by user.");
    }

    return this.snapshot(execution);
  }

  async shutdown(): Promise<void> {
    if (canTransition(CODE_MODE_MANAGER_TRANSITIONS, this.state, "close")) {
      this.state = transition(CODE_MODE_MANAGER_TRANSITIONS, this.state, "close", "CodeModeManager");
    }

    const executions = [...this.executions.values()];

    for (const execution of executions) {
      if (execution.cleanupTimer) clearTimeout(execution.cleanupTimer);
    }

    await Promise.allSettled(executions.flatMap((execution) => (
      execution.state === "running" || execution.state === "cancelling"
        ? [this.stop(execution, "DevSpace shutting down.")]
        : []
    )));
    this.completedIds.clear();
    this.executions.clear();
  }

  private stop(execution: Execution, reason: string): Promise<void> {
    if (execution.stopPromise) return execution.stopPromise;

    if (!canTransition(EXECUTION_TRANSITIONS, execution.state, "cancel")) {
      return Promise.resolve();
    }

    execution.state = transition(EXECUTION_TRANSITIONS, execution.state, "cancel", "CodeModeExecution");
    execution.stopPromise = (async () => {
      execution.controller.abort(new Error(reason));
      const [, terminated] = await Promise.allSettled([execution.done, execution.processes.terminate()]);

      if (terminated.status === "fulfilled") recordUnconfirmedExits(execution, terminated.value);
    })();

    return execution.stopPromise;
  }

  private get(workspaceId: string, id: string, callerId: string): Execution {
    const execution = this.executions.get(id);

    if (!execution || execution.workspaceId !== workspaceId || execution.callerId !== callerId) {
      throw new Error("Code execution does not exist in this workspace for this caller.");
    }

    return execution;
  }

  private snapshot(execution: Execution): ExecutionSnapshot {
    const result = execution.result;
    const status: Status = execution.state === "cancelling" ? "running" : execution.state;

    return {
      execution_id: execution.id,
      running: execution.state === "running" || execution.state === "cancelling",
      status,
      ...optionalFields(result?.ok ? { result: result.value } : undefined),
      ...optionalFields(result ? {
        output: result.output.filter((item) => item.type === "text").map((item) => item.text),
        calls: result.calls,
      } : undefined),
      ...optionalFields(execution.error ? { error: execution.error } : undefined),
    };
  }

  private async wait(execution: Execution, ms: number): Promise<void> {
    if (ms === 0) return;

    let timer: NodeJS.Timeout | undefined;

    try {
      await Promise.race([
        execution.done,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async run(execution: Execution, registry: CodeModeRegistry, code: string): Promise<void> {
    try {
      // The worker and WASM runtime are loaded only when the experimental mode runs a script.
      const { CodemodeSandbox } = await import("@earendil-works/pi-codemode");
      let calls = 0;
      const limit = concurrencyLimiter(MAX_CONCURRENT_CALLS);

      const tools = registry.executeTools(execution.workspaceId, execution.callerId)
        .map((tool) => ({
          ...tool,
          execute: async (args: WireInput, context: Parameters<typeof tool.execute>[1]) => {
            if (++calls > MAX_CALLS) throw new Error(`Code Mode limit exceeded: ${MAX_CALLS} tool calls.`);

            return limit(async () => {
              if (execution.controller.signal.aborted) throw new Error("Code execution cancelled.");

              return this.processes.runOwned(execution.processes, () => tool.execute(args, context));
            });
          },
        }));

      const sandbox = new CodemodeSandbox({
        tools,
        timeoutMs: this.maxScriptMs,
        memoryLimitBytes: 256 * 1024 * 1024,
      });

      try {
        execution.result = await sandbox.execute(code, { signal: execution.controller.signal });

        const event: ExecutionEvent = execution.controller.signal.aborted
          ? "cancelled"
          : execution.result.ok
            ? "complete"
            : "fail";

        if (canTransition(EXECUTION_TRANSITIONS, execution.state, event)) {
          execution.state = transition(EXECUTION_TRANSITIONS, execution.state, event, "CodeModeExecution");
        }

        if (!execution.result.ok) execution.error = execution.result.error.message;
      } finally {
        await sandbox.close();
      }
    } catch (error) {
      execution.error = error instanceof Error ? error.message : String(error);
      const event: ExecutionEvent = execution.controller.signal.aborted ? "cancelled" : "fail";

      if (canTransition(EXECUTION_TRANSITIONS, execution.state, event)) {
        execution.state = transition(EXECUTION_TRANSITIONS, execution.state, event, "CodeModeExecution");
      }
    } finally {
      if (execution.state !== "completed") recordUnconfirmedExits(execution, await execution.processes.terminate());
      execution.finishedAt = performance.now();

      if (this.state === "open") {
        this.completedIds.add(execution.id);

        execution.cleanupTimer = setTimeout(() => {
          this.completedIds.delete(execution.id);
          this.executions.delete(execution.id);
        }, this.completedTtlMs);
        execution.cleanupTimer.unref();

        while (this.completedIds.size > this.maxCompletedExecutions) {
          const oldestId = this.completedIds.values().next().value;

          if (oldestId === undefined) break;
          this.completedIds.delete(oldestId);
          const evicted = this.executions.get(oldestId);

          if (evicted?.cleanupTimer) clearTimeout(evicted.cleanupTimer);
          this.executions.delete(oldestId);
        }
      }
    }
  }
}

// Surface incomplete termination instead of reporting a clean stop.
function recordUnconfirmedExits(execution: Execution, unconfirmed: number): void {
  if (unconfirmed === 0) return;
  const note = `${unconfirmed} command${unconfirmed === 1 ? " was" : "s were"} killed but did not close output; a detached descendant may still be running.`;

  if (!execution.error?.includes(note)) execution.error = execution.error ? `${execution.error} ${note}` : note;
}
