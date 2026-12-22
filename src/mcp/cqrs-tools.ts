import * as z from "zod/v4";
import type { CodeModeExecutions, ExecutionSnapshot } from "../runtime/code-mode-executions.js";
import type { ServerConfig } from "../config.js";
import { isExecutionHandle, parseJobHandle } from "../core/handles.js";
import {
  isTerminalJobStatus,
  jobCallSummarySchema,
  jobSnapshotSchema,
  jobStatusSchema,
  waitModeSchema,
  waitResultFields,
  type JobCallSummary,
  type JobSnapshot,
  type WaitResult,
} from "../core/job-types.js";
import { jsonValueSchema, optionalFields } from "../json-value.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { resolveCallerId } from "../process-sessions.js";
import type { CodeModeRegistry } from "../runtime/code-registry.js";
import { MAX_JOB_HANDLES_PER_CALL, type JobCoordinator } from "../runtime/job-coordinator.js";
import type { QueryResult, QueryRunner } from "../runtime/query-runner.js";
import { resultOutputSchema, runLoggedToolOperation, textBlock } from "../tool-surfaces/shared.js";
import { workspaceIdDescription } from "../tool-surfaces/types.js";
import { AccessDeniedError } from "../roots.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";

const READ_ONLY_MCP_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const EXECUTE_MCP_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const CANCEL_MCP_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SCRIPT_DESCRIPTION =
  "JavaScript async function body (no Buffer, fs, process, timers, imports or network). Call only exact tools.name(args) declared by open_workspace; workspace_id is bound for you. Use await and return; the returned value is the result. Backtick template literals interpret ${VAR}, \\n, and \\0 as JS escapes; use String.raw or tools.write when embedding shell or file content.";

/** Handle forms a model may pass; subagent and workflow handles are named only when those tools exist. */
function jobHandlesDescription(subagents: boolean): string {
  const agentHandles = subagents ? ", subagent handles (agt_... or agent:<request_id>), workflow handles (wfl_...)" : "";

  return `1-${MAX_JOB_HANDLES_PER_CALL} job handles: execution_id from execute (exec_...), proc_<session_id> for a background command${agentHandles}.`;
}

/** Dependencies required to register the 4 CQRS MCP Code Mode tools. */
export interface RegisterCqrsToolsOptions {
  target: McpRegistrationTarget;
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  registry: CodeModeRegistry;
  executions: CodeModeExecutions;
  queries: QueryRunner;
  jobs: JobCoordinator;
}

function mapCalls(calls: ExecutionSnapshot["calls"] | QueryResult["calls"]): JobCallSummary[] | undefined {
  return calls?.map(({ name, status, durationMs }) => ({
    tool: name,
    status,
    duration_ms: Math.round(durationMs),
  }));
}

/**
 * Host-facing result: `content` carries the whole payload as JSON for hosts that read only text,
 * and `structuredContent.result` carries `resultText`, the part a model reads first.
 */
function hostResult<T extends object>(structured: T, resultText: string) {
  return {
    content: [textBlock(JSON.stringify(structured))],
    structuredContent: { ...structured, result: resultText },
  };
}

function queryResponse(result: QueryResult) {
  const value = result.result ?? null;

  return hostResult({
    status: result.status,
    calls: mapCalls(result.calls),
    value,
    output: result.output ?? [],
    ...optionalFields(result.error ? { error: result.error } : undefined),
  }, result.error ? `error: ${result.error}` : JSON.stringify(value));
}

function executionResponse(snapshot: ExecutionSnapshot) {
  const value = snapshot.result ?? null;
  const activeProcessIds = snapshot.active_process_ids?.length ? snapshot.active_process_ids : undefined;

  const resultText = snapshot.running
    ? `running: ${snapshot.execution_id}${activeProcessIds ? ` (${activeProcessIds.join(", ")})` : ""}`
    : snapshot.error
      ? `error: ${snapshot.error}`
      : JSON.stringify(value);

  return hostResult({
    execution_id: snapshot.execution_id,
    running: snapshot.running,
    status: snapshot.status,
    calls: mapCalls(snapshot.calls),
    value,
    output: snapshot.output ?? [],
    ...optionalFields(activeProcessIds ? { active_process_ids: activeProcessIds } : undefined),
    ...optionalFields(snapshot.error ? { error: snapshot.error } : undefined),
  }, resultText);
}

/** One line per job, so `result` summarizes the snapshots instead of repeating them. */
function jobSummaryLines(jobs: readonly JobSnapshot[]): string {
  return jobs.map((job) => `${job.id}: ${job.status}`).join("\n");
}

function waitResponse(result: WaitResult) {
  return hostResult(result, `done: ${result.done} (mode ${result.mode})\n${jobSummaryLines(result.jobs)}`);
}

function allLocalJobHandles(ids: readonly string[]): boolean {
  return ids.every((id) => {
    try {
      const parsed = parseJobHandle(id);

      return parsed.kind === "execution" || parsed.kind === "process";
    } catch {
      return false;
    }
  });
}

async function resolveJobWorkspace(
  workspaces: WorkspaceRegistry,
  workspaceId: string,
  ids: readonly string[],
): Promise<Workspace> {
  try {
    return await workspaces.getWorkspace(workspaceId);
  } catch (error) {
    if (
      error instanceof AccessDeniedError
      && error.message.startsWith("Workspace root is no longer accessible:")
      && allLocalJobHandles(ids)
    ) {
      const known = workspaces.getKnownWorkspace(workspaceId);

      if (known) return known;
    }

    throw error;
  }
}

function cancelResponse(jobs: JobSnapshot[]) {
  return hostResult({ jobs }, jobSummaryLines(jobs));
}

/** Log correlation for `wait` and `cancel`: the execution a call is about, when its first handle is one. */
function executionLogField(ids: readonly string[]) {
  const firstId = ids[0];

  return optionalFields(firstId !== undefined && isExecutionHandle(firstId) ? { executionId: firstId } : undefined);
}

function executionLogFields(snapshot: ExecutionSnapshot) {
  return {
    executionId: snapshot.execution_id,
    running: snapshot.running,
    status: snapshot.status,
    success: snapshot.status !== "failed",
    ...optionalFields(snapshot.error ? { error: snapshot.error } : undefined),
  };
}

/**
 * Registers the CQRS MCP edge. `query` and `wait` are `readOnlyHint: true`, so hosts run them
 * without an approval prompt; `execute` and `cancel` are not. Titles and descriptions here are
 * model-facing and written for remote hosts with a per-turn call cap and a ~60 s HTTP ceiling.
 */
export function registerCqrsTools({
  target,
  config,
  workspaces,
  registry,
  executions,
  queries,
  jobs,
}: RegisterCqrsToolsOptions): void {
  const { defaultExecYieldMs, defaultPollYieldMs, maxYieldMs } = config.processes;
  const defaultQueryYieldMs = queries.defaultTimeoutMs;
  // Subagent tools are registered only when subagents are enabled; descriptions must not name absent tools.
  const subagents = config.subagents.enabled;

  const queryYieldSchema = z.number().int().min(1).max(maxYieldMs).optional()
    .describe(`Milliseconds before the query is aborted. Defaults to ${defaultQueryYieldMs}, maximum ${maxYieldMs}.`);

  const execYieldSchema = z.number().int().min(0).max(maxYieldMs).optional()
    .describe(`Milliseconds to hold this call before returning a still-running script with running: true. Defaults to ${defaultExecYieldMs}, maximum ${maxYieldMs}.`);

  const waitYieldSchema = z.number().int().min(0).max(maxYieldMs).optional()
    .describe(`Milliseconds to hold this call before returning the handles still running. 0 returns the current state at once. Defaults to ${defaultPollYieldMs}, maximum ${maxYieldMs}.`);

  const jobHandlesSchema = z.array(z.string().min(1)).min(1).max(MAX_JOB_HANDLES_PER_CALL)
    .describe(jobHandlesDescription(subagents));

  const querySummary = registry.compactSummary("query");
  const executeSummary = registry.compactSummary("execute");

  const queryDescriptionSuffix = querySummary ? ` Tools: ${querySummary}.` : "";
  const executeDescriptionSuffix = executeSummary ? ` Execute-only tools (plus query tools): ${executeSummary}.` : "";

  target.registerTool(
    "query",
    {
      title: "Query workspace (read-only)",
      description:
        `Default tool for all inspection: runs a read-only JavaScript script and never needs approval. The script can call only the read-only tools.* declared by open_workspace (read, list, search, git_read, job_*${subagents ? " and agent_* lookups" : " lookups"}); it cannot edit files${subagents ? ", run commands or start subagents" : " or run commands"}, and leaves no job behind. Batch every independent lookup into one script with Promise.all and return only the data you need. A script that runs past yield_time_ms is aborted.${queryDescriptionSuffix}`,
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        code: z.string().min(1).describe(SCRIPT_DESCRIPTION),
        yield_time_ms: queryYieldSchema,
      },
      outputSchema: resultOutputSchema({
        status: z.enum(["completed", "failed"]),
        value: jsonValueSchema.nullable().optional().describe("The script's return value."),
        output: z.array(z.string()).optional().describe("console output of the script."),
        error: z.string().optional(),
        calls: z.array(jobCallSummarySchema).optional(),
      }),
      annotations: READ_ONLY_MCP_ANNOTATIONS,
    },
    async ({ workspace_id, code, yield_time_ms }, { authInfo, signal }) => {
      const startedAt = performance.now();

      return queryResponse(await runLoggedToolOperation(
        config,
        { tool: "query", workspaceId: workspace_id },
        startedAt,
        async () => {
          await workspaces.getWorkspace(workspace_id);

          return queries.run(registry, workspace_id, code, {
            yieldTimeMs: yield_time_ms,
            callerId: resolveCallerId(authInfo),
            signal,
          });
        },
        (result) => ({
          status: result.status,
          success: result.status === "completed",
          ...optionalFields(result.error ? { error: result.error } : undefined),
        }),
      ));
    },
  );

  target.registerTool(
    "execute",
    {
      title: "Execute JavaScript (can modify)",
      description:
        `Run a JavaScript script that can edit files${subagents ? ", run shell commands and start subagents or workflows" : " and run shell commands"} through the tools.* declared by open_workspace. Each call may need approval, so put everything one step needs into a single script${subagents ? ", including all parallel agent_run dispatches," : ""} instead of sending several execute calls; use query for anything read-only. A script still running after yield_time_ms keeps running and returns running: true with its execution_id: pass that to wait, or to cancel. Never re-send the script to check on it, because that runs it again.${executeDescriptionSuffix}`,
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        code: z.string().min(1).describe(SCRIPT_DESCRIPTION),
        yield_time_ms: execYieldSchema,
      },
      outputSchema: resultOutputSchema({
        execution_id: z.string().describe("Handle of this script (exec_...); pass it to wait or cancel while running is true."),
        running: z.boolean(),
        status: jobStatusSchema,
        value: jsonValueSchema.nullable().optional().describe("The script's return value once completed."),
        output: z.array(z.string()).optional().describe("console output of the script."),
        error: z.string().optional(),
        calls: z.array(jobCallSummarySchema).optional(),
        active_process_ids: z.array(z.string()).optional(),
      }),
      annotations: EXECUTE_MCP_ANNOTATIONS,
    },
    async ({ workspace_id, code, yield_time_ms }, { authInfo, signal }) => {
      const startedAt = performance.now();

      return executionResponse(await runLoggedToolOperation(
        config,
        { tool: "execute", workspaceId: workspace_id },
        startedAt,
        async () => {
          await workspaces.getWorkspace(workspace_id);

          return executions.start(
            registry,
            workspace_id,
            code,
            yield_time_ms,
            resolveCallerId(authInfo),
            signal,
          );
        },
        executionLogFields,
      ));
    },
  );

  target.registerTool(
    "wait",
    {
      title: "Wait for jobs (read-only)",
      description:
        "Block until running jobs finish; read-only and never needs approval. Use this instead of polling job_status in query or re-sending execute. mode 'all' (default) returns once every handle has finished; 'any' returns as soon as one has. If the yield window ends first it returns done: false with running_ids. For jobs that need minutes, wait once or twice at most, then report the handles and resume in a later turn rather than spending calls on repeated waits.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        ids: jobHandlesSchema,
        mode: waitModeSchema.optional().describe("'all' (default): return when every handle has finished. 'any': return when the first one has."),
        yield_time_ms: waitYieldSchema,
      },
      outputSchema: resultOutputSchema(waitResultFields),
      annotations: READ_ONLY_MCP_ANNOTATIONS,
    },
    async ({ workspace_id, ids, mode, yield_time_ms }, { authInfo, signal }) => {
      const startedAt = performance.now();

      return waitResponse(await runLoggedToolOperation(
        config,
        { tool: "wait", workspaceId: workspace_id, ...executionLogField(ids) },
        startedAt,
        async () => {
          const workspace = await resolveJobWorkspace(workspaces, workspace_id, ids);

          return jobs.wait(workspace, ids, resolveCallerId(authInfo), {
            ...optionalFields(mode !== undefined ? { mode } : undefined),
            ...optionalFields(yield_time_ms !== undefined ? { yieldTimeMs: yield_time_ms } : undefined),
            signal,
          });
        },
        (result) => ({
          running: result.running_ids.length > 0,
          status: result.done ? "completed" : "running",
          success: true,
        }),
      ));
    },
  );

  target.registerTool(
    "cancel",
    {
      title: "Cancel jobs",
      description:
        "Stop running jobs and the processes they started. A script or command that has already finished is returned unchanged. Returns the state of every handle after the attempt.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        ids: jobHandlesSchema,
      },
      outputSchema: resultOutputSchema({
        jobs: z.array(jobSnapshotSchema),
      }),
      annotations: CANCEL_MCP_ANNOTATIONS,
    },
    async ({ workspace_id, ids }, { authInfo }) => {
      const startedAt = performance.now();

      return cancelResponse(await runLoggedToolOperation(
        config,
        { tool: "cancel", workspaceId: workspace_id, ...executionLogField(ids) },
        startedAt,
        async () => {
          const workspace = await resolveJobWorkspace(workspaces, workspace_id, ids);

          return jobs.cancel(workspace, ids, resolveCallerId(authInfo));
        },
        (cancelledJobs) => {
          const anyRunning = cancelledJobs.some((job) => !isTerminalJobStatus(job.status));

          return {
            running: anyRunning,
            status: anyRunning ? "running" : "cancelled",
            success: true,
          };
        },
      ));
    },
  );
}
