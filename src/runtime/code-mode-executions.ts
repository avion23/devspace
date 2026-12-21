import { randomUUID } from "node:crypto";
import type { CodemodeResult } from "@earendil-works/pi-codemode";
import { codeModeCallGate, SANDBOX_MEMORY_LIMIT_BYTES } from "../core/concurrency.js";
import { formatExecutionHandle, formatProcessHandle } from "../core/handles.js";
import type { JobStatus } from "../core/job-types.js";
import { DEFAULT_YIELD_MS, MAX_YIELD_MS, resolveYieldMs, settleWithin } from "../core/wait-window.js";
import { fsmStart, fsmStepOrStay, type FsmSnapshot, type TransitionTable } from "../fsm.js";
import { optionalFields, type WireInput } from "../json-value.js";
import { LOCAL_CALLER_ID, ProcessOwner, type ProcessSessionManager } from "../process-sessions.js";
import type { CodeModeRegistry } from "./code-registry.js";
import { annotateScriptError } from "./quickjs-error-hint.js";
import { loadCachedCodemodeRuntime } from "./quickjs-wasm.js";

export const MAX_SCRIPT_MS = 60 * 60_000;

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
  fsm: FsmSnapshot<ExecutionState, ExecutionEvent>;
  controller: AbortController;
  processes: ProcessOwner;
  startedAtMonotonic: number;
  done: Promise<void>;
  stopPromise?: Promise<void>;
  result?: CodemodeResult;
  error?: string;
  cleanupTimer?: NodeJS.Timeout;
}

export interface ExecutionSnapshot {
  execution_id: string;
  running: boolean;
  status: JobStatus;
  result?: unknown;
  output?: string[];
  error?: string;
  calls?: CodemodeResult["calls"];
  active_process_ids?: string[];
  elapsed_ms?: number;
}

/** Active and bounded recent process session IDs owned by a single Code Mode execution. */
export interface OwnedProcessSessionIds {
  active: number[];
  recent: number[];
}

export class CodeModeExecutions {
  private readonly executions = new Map<string, Execution>();
  private readonly completedIds = new Set<string>();
  private fsm = fsmStart<CodeModeManagerState, CodeModeManagerEvent>("open");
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
    this.maxYieldMs = options.maxYieldMs ?? MAX_YIELD_MS;
    this.maxScriptMs = options.maxScriptMs ?? MAX_SCRIPT_MS;
    this.defaultExecYieldMs = options.defaultExecYieldMs ?? Math.min(DEFAULT_YIELD_MS, this.maxYieldMs);
    this.defaultPollYieldMs = options.defaultPollYieldMs ?? Math.min(DEFAULT_YIELD_MS, this.maxYieldMs);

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

  /**
   * Starts a script and holds for the yield window. `signal` belongs to the request, not the
   * script: aborting it ends the hold at once and leaves a started script running for `wait`.
   */
  async start(
    registry: CodeModeRegistry,
    workspaceId: string,
    code: string,
    yieldTimeMs?: number,
    callerId = LOCAL_CALLER_ID,
    signal?: AbortSignal,
  ): Promise<ExecutionSnapshot> {
    if (this.fsm.state !== "open") throw new Error("DevSpace is shutting down; Code Mode scripts can no longer start.");

    // Nobody would receive the handle of a script started for an already-abandoned request.
    if (signal?.aborted) throw new Error("Request aborted before the script started.");

    const yieldMs = resolveYieldMs(yieldTimeMs, this.defaultExecYieldMs, this.maxYieldMs);

    let active = 0;

    for (const execution of this.executions.values()) {
      if (isActive(execution.fsm.state)) active++;
    }

    if (active >= MAX_RUNNING_EXECUTIONS) {
      throw new Error(`DevSpace is already running ${MAX_RUNNING_EXECUTIONS} Code Mode scripts. Wait for one with wait or stop one with cancel, then retry.`);
    }

    const id = formatExecutionHandle(randomUUID());

    const execution: Execution = {
      id,
      workspaceId,
      callerId,
      fsm: fsmStart("running"),
      controller: new AbortController(),
      processes: new ProcessOwner(callerId),
      startedAtMonotonic: performance.now(),
      done: Promise.resolve(),
    };

    this.executions.set(id, execution);
    execution.done = this.run(execution, registry, code);
    await settleWithin(execution.done, yieldMs, signal);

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

  /** Returns active and bounded recent process session IDs owned by one execution. */
  ownedProcessSessionIds(workspaceId: string, id: string, callerId = LOCAL_CALLER_ID): OwnedProcessSessionIds {
    const execution = this.get(workspaceId, id, callerId);

    return {
      active: execution.processes.activeSessionIds(),
      recent: execution.processes.recentSessionIds(),
    };
  }

  /** Lifecycle of the manager itself: `open` until `shutdown` closes it. */
  introspect(): FsmSnapshot<CodeModeManagerState, CodeModeManagerEvent> {
    return this.fsm;
  }

  /** Lifecycle of one owned execution: current state, transition count and the event behind the latest transition. */
  introspectExecution(workspaceId: string, id: string, callerId = LOCAL_CALLER_ID): FsmSnapshot<ExecutionState, ExecutionEvent> {
    return this.get(workspaceId, id, callerId).fsm;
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
    const waitMs = resolveYieldMs(ms, this.defaultPollYieldMs, this.maxYieldMs);

    if (isActive(execution.fsm.state)) await settleWithin(execution.done, waitMs, signal);

    return this.snapshot(execution);
  }

  /** Resolves once the script has stopped and every command it started has exited. */
  async cancel(workspaceId: string, id: string, callerId = LOCAL_CALLER_ID): Promise<ExecutionSnapshot> {
    const execution = this.get(workspaceId, id, callerId);

    if (isActive(execution.fsm.state)) {
      await this.stop(execution, "Execution cancelled by user.");
    }

    return this.snapshot(execution);
  }

  async shutdown(): Promise<void> {
    // A repeated shutdown is ignored explicitly: `closed` lists no event.
    this.fsm = fsmStepOrStay(CODE_MODE_MANAGER_TRANSITIONS, this.fsm, "close");

    const executions = [...this.executions.values()];

    for (const execution of executions) {
      if (execution.cleanupTimer) clearTimeout(execution.cleanupTimer);
    }

    await Promise.allSettled(executions.flatMap((execution) => (
      isActive(execution.fsm.state) ? [this.stop(execution, "DevSpace shutting down.")] : []
    )));
    this.completedIds.clear();
    this.executions.clear();
  }

  private stop(execution: Execution, reason: string): Promise<void> {
    if (execution.stopPromise) return execution.stopPromise;

    const cancelling = fsmStepOrStay(EXECUTION_TRANSITIONS, execution.fsm, "cancel");

    // Already settled: there is nothing left to stop.
    if (cancelling === execution.fsm) return Promise.resolve();

    execution.fsm = cancelling;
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
    // A cancelling script is still running from the caller's point of view until it has stopped.
    const status: JobStatus = execution.fsm.state === "cancelling" ? "running" : execution.fsm.state;
    const running = isActive(execution.fsm.state);
    const activeIds = running ? execution.processes.activeSessionIds().map(formatProcessHandle) : undefined;
    const elapsedMs = running ? Math.max(0, Math.round(performance.now() - execution.startedAtMonotonic)) : undefined;

    return {
      execution_id: execution.id,
      running,
      status,
      ...optionalFields(activeIds?.length ? { active_process_ids: activeIds } : undefined),
      ...optionalFields(elapsedMs !== undefined ? { elapsed_ms: elapsedMs } : undefined),
      ...optionalFields(result?.ok ? { result: result.value } : undefined),
      ...optionalFields(result ? {
        output: result.output.filter((item) => item.type === "text").map((item) => item.text),
        calls: result.calls,
      } : undefined),
      ...optionalFields(execution.error ? { error: execution.error } : undefined),
    };
  }

  private async run(execution: Execution, registry: CodeModeRegistry, code: string): Promise<void> {
    try {
      // The worker and WASM runtime are loaded and compiled once when the experimental mode runs a script.
      const { CodemodeSandbox, wasm } = await loadCachedCodemodeRuntime();
      const gate = codeModeCallGate(execution.controller.signal);

      const tools = registry.executeTools(execution.workspaceId, execution.callerId)
        .map((tool) => ({
          ...tool,
          execute: (args: WireInput, context: Parameters<typeof tool.execute>[1]) => gate(
            async () => this.processes.runOwned(execution.processes, () => tool.execute(args, context)),
          ),
        }));

      const sandbox = new CodemodeSandbox({
        tools,
        globals: [registry.searchToolsGlobal("all")],
        wasm,
        timeoutMs: this.maxScriptMs,
        memoryLimitBytes: SANDBOX_MEMORY_LIMIT_BYTES,
      });

      try {
        execution.result = await sandbox.execute(code, { signal: execution.controller.signal });

        const event: ExecutionEvent = execution.controller.signal.aborted
          ? "cancelled"
          : execution.result.ok
            ? "complete"
            : "fail";

        execution.fsm = fsmStepOrStay(EXECUTION_TRANSITIONS, execution.fsm, event);

        if (!execution.result.ok) execution.error = annotateScriptError(execution.result.error.message);
      } finally {
        await sandbox.close();
      }
    } catch (error) {
      execution.error = annotateScriptError(error instanceof Error ? error.message : String(error));
      const event: ExecutionEvent = execution.controller.signal.aborted ? "cancelled" : "fail";

      execution.fsm = fsmStepOrStay(EXECUTION_TRANSITIONS, execution.fsm, event);
    } finally {
      if (execution.fsm.state !== "completed") recordUnconfirmedExits(execution, await execution.processes.terminate());

      if (this.fsm.state === "open") {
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

function isActive(state: ExecutionState): boolean {
  switch (state) {
    case "running":
    case "cancelling":
      return true;
    case "completed":
    case "failed":
    case "cancelled":
      return false;
  }
}

// Surface incomplete termination instead of reporting a clean stop.
function recordUnconfirmedExits(execution: Execution, unconfirmed: number): void {
  if (unconfirmed === 0) return;
  const note = `${unconfirmed} command${unconfirmed === 1 ? " was" : "s were"} killed but did not close output; a detached descendant may still be running.`;

  if (!execution.error?.includes(note)) execution.error = execution.error ? `${execution.error} ${note}` : note;
}
