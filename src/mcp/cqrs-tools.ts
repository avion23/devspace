import * as z from "zod/v4";
import type { CodeModeExecutions, ExecutionSnapshot } from "../code-mode-executions.js";
import type { ServerConfig } from "../config.js";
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
import { LOCAL_CALLER_ID } from "../process-sessions.js";
import type { CodeModeRegistry } from "../runtime/code-registry.js";
import type { JobCoordinator } from "../runtime/job-coordinator.js";
import type { QueryResult, QueryRunner } from "../runtime/query-runner.js";
import { resultOutputSchema, runLoggedToolOperation, textBlock } from "../tool-surfaces/shared.js";
import { workspaceIdDescription } from "../tool-surfaces/types.js";
import type { WorkspaceRegistry } from "../workspaces.js";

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

function queryResponse(result: QueryResult) {
  const structured = {
    status: result.status,
    calls: mapCalls(result.calls),
    value: result.result ?? null,
    output: result.output ?? [],
    ...optionalFields(result.error ? { error: result.error } : undefined),
  };

  return {
    content: [textBlock(JSON.stringify(structured))],
    structuredContent: {
      ...structured,
      result: JSON.stringify(structured.value),
    },
  };
}

function executionResponse(snapshot: ExecutionSnapshot) {
  const structured = {
    ...snapshot,
    job_id: snapshot.execution_id,
    calls: mapCalls(snapshot.calls),
    value: snapshot.result ?? null,
    output: snapshot.output ?? [],
  };

  return {
    content: [textBlock(JSON.stringify(structured))],
    structuredContent: {
      ...structured,
      result: JSON.stringify(structured.value),
    },
  };
}

function waitResponse(result: WaitResult) {
  return {
    content: [textBlock(JSON.stringify(result))],
    structuredContent: {
      ...result,
      result: JSON.stringify(result),
    },
  };
}

function cancelResponse(jobs: JobSnapshot[]) {
  const structured = { jobs };

  return {
    content: [textBlock(JSON.stringify(structured))],
    structuredContent: {
      ...structured,
      result: JSON.stringify(structured),
    },
  };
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
 * Registers the CQRS MCP edge: read-only `query` & `wait`, mutating `execute` & `cancel`.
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

  const queryYieldSchema = z.number().int().min(1).max(maxYieldMs).optional()
    .describe(`Milliseconds before aborting a synchronous read-only query. Defaults to ${maxYieldMs}, maximum ${maxYieldMs}.`);

  const execYieldSchema = z.number().int().min(0).max(maxYieldMs).optional()
    .describe(`Milliseconds to wait before returning a running execution. Defaults to ${defaultExecYieldMs}, maximum ${maxYieldMs}.`);

  const waitYieldSchema = z.number().int().min(0).max(maxYieldMs).optional()
    .describe(`Milliseconds to wait before returning running handles. Defaults to ${defaultPollYieldMs}, maximum ${maxYieldMs}.`);

  target.registerTool(
    "query",
    {
      title: "Query workspace (read-only)",
      description:
        "Execute batched strictly read-only JavaScript using read/list/search/git_read/job_*/agent_* read tools. Cannot mutate files, run shell commands, or start agents.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        code: z.string().min(1),
        yield_time_ms: queryYieldSchema,
      },
      outputSchema: resultOutputSchema({
        status: z.enum(["completed", "failed"]),
        value: jsonValueSchema.nullable().optional(),
        output: z.array(z.string()).optional(),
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
            callerId: authInfo?.clientId ?? LOCAL_CALLER_ID,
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
      title: "Execute JavaScript",
      description:
        "Execute confined JavaScript using read, write, shell, and subagent tools declared by open_workspace. If still running after the yield window, returns `execution_id` (`job_id`) for `wait` or `cancel`.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        code: z.string().min(1),
        yield_time_ms: execYieldSchema,
      },
      outputSchema: resultOutputSchema({
        execution_id: z.string(),
        job_id: z.string(),
        running: z.boolean(),
        status: jobStatusSchema,
        value: jsonValueSchema.nullable().optional(),
        output: z.array(z.string()).optional(),
        error: z.string().optional(),
        calls: z.array(jobCallSummarySchema).optional(),
      }),
      annotations: EXECUTE_MCP_ANNOTATIONS,
    },
    async ({ workspace_id, code, yield_time_ms }, { authInfo }) => {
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
            authInfo?.clientId ?? LOCAL_CALLER_ID,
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
        "Wait without side effects for `any` or `all` handles (`exec_...`, `proc_...`, `agt_...`, `agent:...`, `wfl_...`) to finish or return current progress after the yield window.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        ids: z.array(z.string().min(1)).min(1).describe("Job handles to wait on."),
        mode: waitModeSchema.optional().describe("Barrier mode: 'all' (default) waits for all handles; 'any' returns as soon as any handle finishes."),
        yield_time_ms: waitYieldSchema,
      },
      outputSchema: resultOutputSchema(waitResultFields),
      annotations: READ_ONLY_MCP_ANNOTATIONS,
    },
    async ({ workspace_id, ids, mode, yield_time_ms }, { authInfo, signal }) => {
      const startedAt = performance.now();
      const firstId = ids[0];

      return waitResponse(await runLoggedToolOperation(
        config,
        {
          tool: "wait",
          workspaceId: workspace_id,
          ...optionalFields(firstId?.startsWith("exec_") ? { executionId: firstId } : undefined),
        },
        startedAt,
        async () => {
          const workspace = await workspaces.getWorkspace(workspace_id);

          return jobs.wait(workspace, ids, authInfo?.clientId ?? LOCAL_CALLER_ID, {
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
      description: "Cancel one or more running handles (`exec_...`, `proc_...`, `agt_...`, `agent:...`, `wfl_...`) and owned subprocesses.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        ids: z.array(z.string().min(1)).min(1).describe("Job handles to cancel."),
      },
      outputSchema: resultOutputSchema({
        jobs: z.array(jobSnapshotSchema),
      }),
      annotations: CANCEL_MCP_ANNOTATIONS,
    },
    async ({ workspace_id, ids }, { authInfo }) => {
      const startedAt = performance.now();
      const firstId = ids[0];

      return cancelResponse(await runLoggedToolOperation(
        config,
        {
          tool: "cancel",
          workspaceId: workspace_id,
          ...optionalFields(firstId?.startsWith("exec_") ? { executionId: firstId } : undefined),
        },
        startedAt,
        async () => {
          const workspace = await workspaces.getWorkspace(workspace_id);

          return jobs.cancel(workspace, ids, authInfo?.clientId ?? LOCAL_CALLER_ID);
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
