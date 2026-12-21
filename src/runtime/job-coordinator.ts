import {
  canonicalHandleKey,
  formatAgentHandle,
  formatProcessHandle,
  formatWorkflowHandle,
  parseJobHandle,
  type ParsedJobHandle,
} from "../core/handles.js";
import {
  isTerminalJobStatus,
  type JobCallSummary,
  type JobSnapshot,
  type JobStatus,
  type WaitMode,
  type WaitResult,
} from "../core/job-types.js";
import { budgetTextOutput, MAX_OUTPUT_MAX_BYTES, type BudgetedOutput } from "../core/output-budget.js";
import type { JobReadPort } from "../core/ports.js";
import { DEFAULT_YIELD_MS, MAX_YIELD_MS, resolveYieldMs } from "../core/wait-window.js";
import type { CodeModeExecutions, ExecutionSnapshot } from "./code-mode-executions.js";
import { isJsonValue, optionalFields, type JsonValue, type WireInput } from "../json-value.js";
import type { LocalAgentTurnEvent } from "../local-agent-events.js";
import type { LocalAgentWaitResult } from "../local-agent-manager.js";
import type { LocalAgentRecord } from "../local-agent-store.js";
import { STOP_ESCALATION_MS, type ProcessSessionManager, type ProcessSessionSummary } from "../process-sessions.js";
import { WORKFLOWS_UNAVAILABLE, type WorkflowRun, type WorkflowStatus } from "../workflow-types.js";
import type { Workspace } from "../workspaces.js";
import { AgentBridgeError, type AgentBridge } from "./agent-bridge.js";

/** Most handles one `wait` or `cancel` call may name; each agent or workflow handle holds a daemon connection while waiting. */
export const MAX_JOB_HANDLES_PER_CALL = 64;

/**
 * Tail window of a process log scanned per `readLog`: error lines are extracted from all of
 * it, and the returned text is cut down from it to the caller's byte budget.
 */
const PROCESS_LOG_SCAN_BYTES = MAX_OUTPUT_MAX_BYTES;

/**
 * Longest `cancel` holds for a stopped process to exit. A process that honors SIGTERM settles in
 * milliseconds; one that ignores it is killed after `STOP_ESCALATION_MS`, and the margin lets its log flush.
 */
const PROCESS_CANCEL_SETTLE_MS = Math.min(STOP_ESCALATION_MS + 500, 5_000);

/** Configuration options for `JobCoordinator`. */
export interface JobCoordinatorOptions {
  executions: CodeModeExecutions;
  processes: ProcessSessionManager;
  agents?: AgentBridge;
  defaultWaitYieldMs?: number;
  maxWaitYieldMs?: number;
}

/** Options for listing workspace jobs. */
export interface JobListOptions {
  includeAgents?: boolean;
}

/** Options for reading bounded logs from a job handle. */
export interface JobLogOptions {
  maxBytes?: number;
  tailLines?: number;
}

/** Options for waiting on one or more heterogeneous job handles. */
export interface JobWaitOptions {
  mode?: WaitMode;
  yieldTimeMs?: number;
  signal?: AbortSignal;
}

function toJsonResultValue(value: WireInput): JsonValue | undefined {
  if (value === undefined) return undefined;

  if (isJsonValue(value)) return value;

  try {
    const serialized = JSON.stringify(value);

    if (serialized === undefined) return undefined;

    const reparsed = JSON.parse(serialized);

    return isJsonValue(reparsed) ? reparsed : String(value);
  } catch {
    return String(value);
  }
}

/** Combines a concise agent error message with its detail when both carry distinct content. */
export function formatAgentError(message: string | undefined, detail: string | undefined): string | undefined {
  const nonEmptyMessage = message && message.trim().length > 0 ? message : undefined;
  const nonEmptyDetail = detail && detail.trim().length > 0 ? detail : undefined;

  if (nonEmptyMessage && nonEmptyDetail) {
    return nonEmptyMessage.includes(nonEmptyDetail)
      ? nonEmptyMessage
      : `${nonEmptyMessage}: ${nonEmptyDetail}`;
  }

  return nonEmptyMessage ?? nonEmptyDetail;
}

function executionToJobSnapshot(snapshot: ExecutionSnapshot): JobSnapshot {
  const calls: JobCallSummary[] | undefined = snapshot.calls?.map((call) => ({
    tool: call.name,
    status: call.status,
    duration_ms: Math.round(call.durationMs),
  }));

  // SAFETY: Code Mode execution results are arbitrary JSON-compatible runtime values.
  const result = toJsonResultValue(snapshot.result as WireInput);
  const activeProcessIds = snapshot.active_process_ids?.length ? snapshot.active_process_ids : undefined;

  const elapsedSeconds = Math.round((snapshot.elapsed_ms ?? 0) / 1000);

  const summary = snapshot.running
    ? activeProcessIds
      ? `Running ${activeProcessIds.join(", ")} (${elapsedSeconds}s)`
      : `Running script (${elapsedSeconds}s)`
    : undefined;

  return {
    id: snapshot.execution_id,
    kind: "execution",
    status: snapshot.status,
    running: snapshot.running,
    ...optionalFields(summary !== undefined ? { summary } : undefined),
    ...optionalFields(activeProcessIds ? { active_process_ids: activeProcessIds } : undefined),
    ...optionalFields(result !== undefined ? { result } : undefined),
    ...optionalFields(snapshot.output ? { output: snapshot.output } : undefined),
    ...optionalFields(snapshot.error ? { error: snapshot.error } : undefined),
    ...optionalFields(calls ? { calls } : undefined),
    log_available: Boolean((snapshot.output?.length ?? 0) > 0 || snapshot.error || activeProcessIds !== undefined),
  };
}

function processToJobSnapshot(summary: ProcessSessionSummary): JobSnapshot {
  const statusSummary = summary.running
    ? "Running"
    : summary.timedOut
      ? "Timed out"
      : summary.signal !== undefined
        ? `Signal ${summary.signal}`
        : summary.exitCode !== undefined
          ? `Exit ${summary.exitCode}`
          : summary.status;

  return {
    id: formatProcessHandle(summary.sessionId),
    kind: "process",
    status: summary.status,
    running: summary.running,
    summary: statusSummary,
    ...optionalFields(summary.exitCode !== undefined ? { exit_code: summary.exitCode } : undefined),
    log_available: summary.logAvailable,
  };
}

function agentStatusToJobStatus(status: LocalAgentRecord["status"]): JobStatus {
  switch (status) {
    case "starting":
    case "running":
      return "running";
    case "idle":
      return "completed";
    case "error":
      return "failed";
    case "stopped":
      return "cancelled";
  }
}

function agentToJobSnapshot(record: LocalAgentRecord): JobSnapshot {
  const status = agentStatusToJobStatus(record.status);
  const error = formatAgentError(record.error, record.errorDetail);

  return {
    id: formatAgentHandle(record.id),
    kind: "agent",
    status,
    running: !isTerminalJobStatus(status),
    summary: `${record.profileName} (${record.providerInstanceId}) ${record.status}`,
    ...optionalFields(record.latestResponse !== undefined ? { result: record.latestResponse } : undefined),
    ...optionalFields(error !== undefined ? { error } : undefined),
    ...optionalFields(record.worktreePath !== undefined ? { worktree: record.worktreePath } : undefined),
    ...optionalFields(record.branch !== undefined ? { branch: record.branch } : undefined),
    ...optionalFields(record.latestTurnId !== undefined ? { turn_id: record.latestTurnId } : undefined),
    log_available: true,
  };
}

function agentWaitResultToJobSnapshot(handleId: string, entry: LocalAgentWaitResult): JobSnapshot {
  const baseFields = {
    id: handleId,
    kind: "agent" as const,
    ...optionalFields(entry.turnId !== undefined ? { turn_id: entry.turnId } : undefined),
    ...optionalFields(entry.worktree !== undefined ? { worktree: entry.worktree } : undefined),
    ...optionalFields(entry.branch !== undefined ? { branch: entry.branch } : undefined),
    log_available: true,
  };

  switch (entry.status) {
    case "running":
      return {
        ...baseFields,
        status: "running",
        running: true,
      };
    case "completed":
      return {
        ...baseFields,
        status: "completed",
        running: false,
        ...optionalFields(entry.response !== undefined ? { result: entry.response } : undefined),
      };
    case "failed": {
      const error = formatAgentError(entry.error.message, entry.error.detail);

      return {
        ...baseFields,
        status: "failed",
        running: false,
        ...optionalFields(error !== undefined ? { error } : undefined),
      };
    }

    case "stopped": {
      const error = formatAgentError(entry.error?.message, entry.error?.detail);

      return {
        ...baseFields,
        status: "cancelled",
        running: false,
        ...optionalFields(error !== undefined ? { error } : undefined),
      };
    }
  }
}

function workflowStatusToJobStatus(status: WorkflowStatus): JobStatus {
  switch (status) {
    case "starting":
    case "running":
    case "stopping":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "interrupted":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

function workflowToJobSnapshot(run: WorkflowRun): JobSnapshot {
  const status = workflowStatusToJobStatus(run.status);

  return {
    id: formatWorkflowHandle(run.id),
    kind: "workflow",
    status,
    running: !isTerminalJobStatus(status),
    summary: `workflow ${run.name} (${run.callCount} calls) ${run.status}`,
    ...optionalFields(run.result !== undefined ? { result: run.result } : undefined),
    ...optionalFields(run.error?.message ? { error: run.error.message } : undefined),
    log_available: true,
  };
}

/**
 * Workflow runs of a workspace. A daemon running without the experimental workflow engine has
 * none, which is an answer rather than a failure; every other error propagates.
 */
async function listWorkflowsWhenAvailable(agents: AgentBridge, workspace: Workspace): Promise<WorkflowRun[]> {
  try {
    return await agents.listWorkflows(workspace);
  } catch (error) {
    if (error instanceof AgentBridgeError && error.code === WORKFLOWS_UNAVAILABLE) return [];

    throw error;
  }
}

function formatAgentEventLine(event: LocalAgentTurnEvent): string {
  switch (event.type) {
    case "turn_started":
      return `[${event.at}] #${event.seq} turn_started`;
    case "message":
      return `[${event.at}] #${event.seq} message: ${event.text}`;
    case "tool_started":
      return `[${event.at}] #${event.seq} tool_started ${event.tool}${event.summary ? `: ${event.summary}` : ""}`;
    case "tool_completed":
      return `[${event.at}] #${event.seq} tool_completed ${event.tool} (${event.status})${event.summary ? `: ${event.summary}` : ""}`;
    case "turn_completed":
      return `[${event.at}] #${event.seq} turn_completed (${event.status})${event.errorCode ? ` [${event.errorCode}]` : ""}`;
  }
}

function uniqueParsedHandles(ids: readonly string[]): ParsedJobHandle[] {
  if (ids.length === 0) {
    throw new Error("At least one job id is required.");
  }

  if (ids.length > MAX_JOB_HANDLES_PER_CALL) {
    throw new RangeError(`At most ${MAX_JOB_HANDLES_PER_CALL} job ids are allowed per call; received ${ids.length}.`);
  }

  const seen = new Set<string>();
  const parsed: ParsedJobHandle[] = [];

  for (const id of ids) {
    const entry = parseJobHandle(id);
    const dedupeKey = canonicalHandleKey(entry);

    if (seen.has(dedupeKey)) continue;

    seen.add(dedupeKey);
    parsed.push(entry);
  }

  return parsed;
}

/**
 * Coordinates lifecycle inspection, log reading, multi-handle barrier waits,
 * and cancellation across Code Mode scripts, process sessions, agents, and workflows.
 */
export class JobCoordinator implements JobReadPort {
  private readonly defaultWaitYieldMs: number;
  private readonly maxWaitYieldMs: number;

  constructor(private readonly options: JobCoordinatorOptions) {
    this.maxWaitYieldMs = options.maxWaitYieldMs ?? MAX_YIELD_MS;
    this.defaultWaitYieldMs = options.defaultWaitYieldMs ?? Math.min(DEFAULT_YIELD_MS, this.maxWaitYieldMs);

    if (
      !Number.isFinite(this.maxWaitYieldMs)
      || this.maxWaitYieldMs < 1
      || !Number.isFinite(this.defaultWaitYieldMs)
      || this.defaultWaitYieldMs < 0
      || this.defaultWaitYieldMs > this.maxWaitYieldMs
    ) {
      throw new Error("Wait bounds must satisfy 0 <= defaultWaitYieldMs <= maxWaitYieldMs and maxWaitYieldMs >= 1.");
    }
  }

  /** Lists workspace jobs owned by `callerId` without touching `agentd` unless `includeAgents` is true. */
  async list(
    workspace: Workspace,
    callerId: string,
    options: JobListOptions = {},
  ): Promise<JobSnapshot[]> {
    const snapshots: JobSnapshot[] = [];

    for (const execution of this.options.executions.list(workspace.id, callerId)) {
      snapshots.push(executionToJobSnapshot(execution));
    }

    for (const processSummary of this.options.processes.listOwned(workspace.id, callerId)) {
      snapshots.push(processToJobSnapshot(processSummary));
    }

    if (options.includeAgents && this.options.agents?.isEnabled()) {
      const [agents, workflows] = await Promise.all([
        this.options.agents.list(workspace),
        listWorkflowsWhenAvailable(this.options.agents, workspace),
      ]);

      for (const agent of agents) {
        snapshots.push(agentToJobSnapshot(agent));
      }

      for (const workflow of workflows) {
        snapshots.push(workflowToJobSnapshot(workflow));
      }
    }

    return snapshots;
  }

  /** Returns the current normalized status snapshot for one owned job handle. */
  async getStatus(workspace: Workspace, handle: string, callerId: string): Promise<JobSnapshot> {
    const parsed = parseJobHandle(handle);

    return this.getParsedStatus(workspace, parsed, callerId);
  }

  /** Reads bounded UTF-8 logs and extracted error lines for one owned job handle. */
  async readLog(
    workspace: Workspace,
    handle: string,
    callerId: string,
    options: JobLogOptions = {},
  ): Promise<BudgetedOutput> {
    return this.readLogWithScanLimit(workspace, handle, callerId, options, PROCESS_LOG_SCAN_BYTES);
  }

  private async readLogWithScanLimit(
    workspace: Workspace,
    handle: string,
    callerId: string,
    options: JobLogOptions,
    scanBytes: number,
  ): Promise<BudgetedOutput> {
    const parsed = parseJobHandle(handle);

    switch (parsed.kind) {
      case "execution": {
        const snapshot = this.options.executions.getSnapshot(workspace.id, parsed.rawId, callerId);
        const lines: string[] = [];

        let maxProcessTotalBytes = 0;
        let processTruncated = false;

        if (snapshot.running || (!snapshot.output?.length && !snapshot.error)) {
          const { active, recent } = this.options.executions.ownedProcessSessionIds(
            workspace.id,
            parsed.rawId,
            callerId,
          );

          const targetSessionIds = active.length > 0
            ? active
            : snapshot.running && recent.length > 0
              ? [recent.at(-1)!]
              : [];

          for (const sid of targetSessionIds) {
            try {
              const log = await this.options.processes.readOwnedLog(
                workspace.id,
                sid,
                callerId,
                scanBytes,
              );

              maxProcessTotalBytes = Math.max(maxProcessTotalBytes, log.totalBytes);

              if (log.truncated) processTruncated = true;

              if (log.text.length > 0) {
                lines.push(
                  targetSessionIds.length > 1
                    ? `--- ${formatProcessHandle(sid)} ---\n${log.text}`
                    : log.text,
                );
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);

              if (!message.startsWith("Unknown process session:") && message !== "Process session does not exist for this caller.") {
                throw error;
              }
            }
          }
        }

        if (snapshot.output?.length) {
          lines.push(...snapshot.output);
        }

        if (snapshot.error) {
          lines.push(`error: ${snapshot.error}`);
        }

        const budgeted = budgetTextOutput(lines.join("\n"), options);

        return {
          ...budgeted,
          totalBytes: Math.max(budgeted.totalBytes, maxProcessTotalBytes),
          truncated: budgeted.truncated || processTruncated,
        };
      }

      case "process": {
        const log = await this.options.processes.readOwnedLog(
          workspace.id,
          parsed.sessionId,
          callerId,
          scanBytes,
        );

        const budgeted = budgetTextOutput(log.text, options);

        // Report the size of the whole log, not of the scanned tail window.
        return {
          ...budgeted,
          totalBytes: Math.max(budgeted.totalBytes, log.totalBytes),
          truncated: budgeted.truncated || log.truncated,
        };
      }

      case "agent": {
        const turnEvents = await this.requireAgents().events(workspace, parsed.rawId);
        const lines = turnEvents.events.map(formatAgentEventLine);

        return budgetTextOutput(lines.join("\n"), options);
      }

      case "workflow": {
        const run = await this.requireAgents().getWorkflow(workspace, parsed.rawId);
        const lines = [`workflow ${run.id} (${run.name}): status=${run.status} calls=${run.callCount}`];

        if (run.result !== undefined) {
          lines.push(`result: ${JSON.stringify(run.result)}`);
        }

        if (run.error) {
          lines.push(`error [${run.error.code}]: ${run.error.message}`);
        }

        return budgetTextOutput(lines.join("\n"), options);
      }
    }
  }

  /** Waits for either `any` or `all` handles to reach a terminal state within `yieldTimeMs`. */
  async wait(
    workspace: Workspace,
    ids: readonly string[],
    callerId: string,
    options: JobWaitOptions = {},
  ): Promise<WaitResult> {
    const mode: WaitMode = options.mode ?? "all";
    const yieldMs = resolveYieldMs(options.yieldTimeMs, this.defaultWaitYieldMs, this.maxWaitYieldMs);
    const parsedHandles = uniqueParsedHandles(ids);

    // Pre-validate every handle and ownership before waiting on any of them.
    const initialSnapshots = await Promise.all(
      parsedHandles.map((parsed) => this.getParsedStatus(workspace, parsed, callerId)),
    );

    const anyInitialTerminal = initialSnapshots.some((snapshot) => isTerminalJobStatus(snapshot.status));
    const allInitialTerminal = initialSnapshots.every((snapshot) => isTerminalJobStatus(snapshot.status));

    if ((mode === "any" && anyInitialTerminal) || allInitialTerminal || yieldMs === 0 || options.signal?.aborted) {
      const initialResult = buildWaitResult(mode, initialSnapshots);

      return initialResult.done
        ? initialResult
        : this.attachRunningLogTails(workspace, initialResult, callerId);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), yieldMs);
    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    // Indexed like `parsedHandles`: a snapshot's own id may differ from the alias the caller passed.
    const latest = [...initialSnapshots];
    const waiterErrors: Error[] = [];
    const waiters: Array<Promise<void>> = [];

    for (const [index, parsed] of parsedHandles.entries()) {
      const initial = initialSnapshots[index]!;

      if (isTerminalJobStatus(initial.status)) continue;

      waiters.push((async () => {
        try {
          const updated = await this.waitForParsedHandle(
            workspace,
            parsed,
            yieldMs,
            callerId,
            controller.signal,
          );

          if (updated) {
            latest[index] = updated;

            if (mode === "any" && isTerminalJobStatus(updated.status)) {
              controller.abort();
            }
          }
        } catch (error) {
          const normalizedError = error instanceof Error ? error : new Error(String(error));
          waiterErrors.push(normalizedError);

          if (mode === "all") {
            controller.abort();
          }
        }
      })());
    }

    try {
      await Promise.allSettled(waiters);
    } finally {
      options.signal?.removeEventListener("abort", onCallerAbort);
      controller.abort();
      clearTimeout(timer);
    }

    const result = buildWaitResult(mode, latest);

    if (waiterErrors.length > 0 && !(mode === "any" && result.completed_ids.length > 0)) {
      throw waiterErrors[0]!;
    }

    return result.done
      ? result
      : this.attachRunningLogTails(workspace, result, callerId);
  }

  /** Cancels every named job handle after validating all handles and caller ownership upfront. */
  async cancel(
    workspace: Workspace,
    ids: readonly string[],
    callerId: string,
  ): Promise<JobSnapshot[]> {
    const parsedHandles = uniqueParsedHandles(ids);

    // Pre-validate ownership and handle validity for every target before mutating state.
    await Promise.all(
      parsedHandles.map((parsed) => this.getParsedStatus(workspace, parsed, callerId)),
    );

    return Promise.all(
      parsedHandles.map((parsed) => this.cancelParsedHandle(workspace, parsed, callerId)),
    );
  }

  private async attachRunningLogTails(
    workspace: Workspace,
    result: WaitResult,
    callerId: string,
  ): Promise<WaitResult> {
    const jobs = await Promise.all(result.jobs.map(async (snapshot) => {
      if (!snapshot.running || (snapshot.kind !== "execution" && snapshot.kind !== "process")) {
        return snapshot;
      }

      try {
        const log = await this.readLogWithScanLimit(
          workspace,
          snapshot.id,
          callerId,
          { maxBytes: 1536, tailLines: 12 },
          8192,
        );

        if (log.text.trim().length === 0) return snapshot;

        return { ...snapshot, log_tail: log.text };
      } catch {
        return snapshot;
      }
    }));

    return { ...result, jobs };
  }

  private requireAgents(): AgentBridge {
    if (!this.options.agents || !this.options.agents.isEnabled()) {
      throw new Error("Subagents are disabled in DevSpace configuration.");
    }

    return this.options.agents;
  }

  private async getParsedStatus(
    workspace: Workspace,
    parsed: ParsedJobHandle,
    callerId: string,
  ): Promise<JobSnapshot> {
    switch (parsed.kind) {
      case "execution":
        return executionToJobSnapshot(
          this.options.executions.getSnapshot(workspace.id, parsed.rawId, callerId),
        );

      case "process":
        return processToJobSnapshot(
          this.options.processes.getOwnedSnapshot(workspace.id, parsed.sessionId, callerId),
        );

      case "agent":
        return agentToJobSnapshot(await this.requireAgents().show(workspace, parsed.rawId));

      case "workflow":
        return workflowToJobSnapshot(await this.requireAgents().getWorkflow(workspace, parsed.rawId));
    }
  }

  private async waitForParsedHandle(
    workspace: Workspace,
    parsed: ParsedJobHandle,
    timeoutMs: number,
    callerId: string,
    signal: AbortSignal,
  ): Promise<JobSnapshot | undefined> {
    switch (parsed.kind) {
      case "execution":
        return executionToJobSnapshot(
          await this.options.executions.waitUntil(workspace.id, parsed.rawId, timeoutMs, callerId, signal),
        );

      case "process":
        return processToJobSnapshot(
          await this.options.processes.waitOwned(workspace.id, parsed.sessionId, timeoutMs, callerId, signal),
        );

      case "agent": {
        const agents = this.requireAgents();

        try {
          const results = await agents.waitAgents(workspace, [parsed.rawId], timeoutMs, signal);
          const entry = results[0];

          if (!entry) {
            return undefined;
          }

          return agentWaitResultToJobSnapshot(parsed.id, entry);
        } catch (error) {
          if (signal.aborted) {
            return undefined;
          }

          throw error;
        }
      }

      case "workflow": {
        const agents = this.requireAgents();

        try {
          return workflowToJobSnapshot(
            await agents.waitWorkflow(workspace, parsed.rawId, timeoutMs, signal),
          );
        } catch (error) {
          if (signal.aborted) {
            return undefined;
          }

          throw error;
        }
      }
    }
  }

  private async cancelParsedHandle(
    workspace: Workspace,
    parsed: ParsedJobHandle,
    callerId: string,
  ): Promise<JobSnapshot> {
    switch (parsed.kind) {
      case "execution":
        return executionToJobSnapshot(
          await this.options.executions.cancel(workspace.id, parsed.rawId, callerId),
        );

      case "process":
        this.options.processes.terminate(workspace.id, parsed.sessionId, callerId);

        // waitOwned resolves with the session's summary however the process ended, and with
        // running: true only if it outlived the SIGKILL escalation.
        return processToJobSnapshot(
          await this.options.processes.waitOwned(workspace.id, parsed.sessionId, PROCESS_CANCEL_SETTLE_MS, callerId),
        );

      case "agent":
        return agentToJobSnapshot(await this.requireAgents().stop(workspace, parsed.rawId));

      case "workflow":
        return workflowToJobSnapshot(await this.requireAgents().cancelWorkflow(workspace, parsed.rawId));
    }
  }
}

function buildWaitResult(mode: WaitMode, jobs: JobSnapshot[]): WaitResult {
  const completedIds: string[] = [];
  const runningIds: string[] = [];

  for (const job of jobs) {
    if (isTerminalJobStatus(job.status)) {
      completedIds.push(job.id);
    } else {
      runningIds.push(job.id);
    }
  }

  const done = mode === "any" ? completedIds.length > 0 : runningIds.length === 0;

  return {
    done,
    mode,
    completed_ids: completedIds,
    running_ids: runningIds,
    jobs,
  };
}
