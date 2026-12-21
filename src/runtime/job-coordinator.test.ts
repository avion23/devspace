import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Result } from "better-result";
import * as z from "zod/v4";
import { loadConfig } from "../config.js";
import { formatProcessHandle } from "../core/handles.js";
import type { LocalAgentWaitResult } from "../local-agent-manager.js";
import type { LocalAgentRecord } from "../local-agent-store.js";
import { registerCqrsTools } from "../mcp/cqrs-tools.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { writeTestDevspaceConfig } from "../test-support/config.js";
import { textBlock } from "../tool-surfaces/shared.js";
import { unsafeNarrow } from "../unsafe-narrow.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";
import { AgentBridge, type AgentClientLike } from "./agent-bridge.js";
import { CodeModeExecutions } from "./code-mode-executions.js";
import { CodeModeRegistry } from "./code-registry.js";
import { formatAgentError, JobCoordinator } from "./job-coordinator.js";
import { QueryRunner } from "./query-runner.js";

const cqrsExecResultSchema = z.object({
  execution_id: z.string(),
  running: z.boolean(),
  result: z.string(),
});

const cqrsQueryResultSchema = z.object({
  status: z.enum(["completed", "failed"]),
  result: z.string(),
});

interface RegisteredCqrsHandler {
  (
    args: { workspace_id: string; code: string; yield_time_ms?: number },
    extra: { authInfo?: { clientId?: string }; signal?: AbortSignal },
  ): Promise<{ structuredContent: object }>;
}

function testWorkspace(root: string): Workspace {
  return {
    id: "ws_job_coord_test",
    root,
    canonicalRoot: root,
    mode: "checkout",
    skills: [],
    skillDiagnostics: [],
    agentProfiles: [],
  };
}

function agentClient(overrides: Partial<AgentClientLike>): AgentClientLike {
  const unused = async (): Promise<never> => {
    throw new Error("This daemon operation is not part of the test.");
  };

  return {
    start: unused,
    continue: unused,
    get: unused,
    list: unused,
    wait: unused,
    stopAgent: unused,
    events: unused,
    runWorkflow: unused,
    getWorkflow: unused,
    listWorkflows: unused,
    waitWorkflow: unused,
    cancelWorkflow: unused,
    ...overrides,
  };
}

function testConfig(workDir: string) {
  return loadConfig(writeTestDevspaceConfig(join(workDir, "config"), {
    storage: { stateDir: join(workDir, "state") },
    workspaces: { allowedRoots: [workDir] },
    subagents: { enabled: true, instructions: "on-demand", providers: [], sandboxFallback: "fail" },
  }));
}

function failedAgentRecord(workspace: Workspace, error: string | undefined, errorDetail: string | undefined): LocalAgentRecord {
  return {
    id: "agt_fail01",
    workspaceId: workspace.id,
    workspaceRoot: workspace.root,
    profileName: "reviewer",
    providerInstanceId: "codex",
    driver: "codex",
    model: "gpt-5",
    writeMode: "read_only",
    status: "error",
    error,
    errorDetail,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:01.000Z",
  };
}

test("formatAgentError combines distinct message and detail without duplication", () => {
  assert.equal(formatAgentError("Turn failed", "429 quota exceeded"), "Turn failed: 429 quota exceeded");
  assert.equal(formatAgentError("Turn failed: 429 quota exceeded", "429 quota exceeded"), "Turn failed: 429 quota exceeded");
  assert.equal(formatAgentError("Turn failed", undefined), "Turn failed");
  assert.equal(formatAgentError("Turn failed", "   "), "Turn failed");
  assert.equal(formatAgentError(undefined, "429 quota exceeded"), "429 quota exceeded");
  assert.equal(formatAgentError(undefined, undefined), undefined);
});

test("readLog and wait surface live stdout, error_lines, active_process_ids, summary, and bounded log_tail for running execute scripts", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-job-coord-live-"));
  const workspace = testWorkspace(workDir);
  const config = testConfig(workDir);
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes, { defaultExecYieldMs: 30_000, maxYieldMs: 30_000 });
  const queries = new QueryRunner({ defaultYieldMs: 10_000, maxYieldMs: 30_000 });
  const registry = new CodeModeRegistry();
  const jobs = new JobCoordinator({ executions, processes });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  registry.registrationTarget.registerTool(
    "bash",
    {
      description: "Runs a shell command.",
      inputSchema: { workspace_id: z.string(), command: z.string() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: false },
    },
    async ({ workspace_id, command }) => {
      const snapshot = await processes.start({
        workspaceId: workspace_id,
        command,
        cwd: workDir,
      });

      return {
        content: [textBlock(snapshot.output)],
        structuredContent: { result: snapshot.output },
      };
    },
  );

  // Capture registered MCP handlers from registerCqrsTools.
  const handlers = new Map<string, RegisteredCqrsHandler>();

  // SAFETY: Test double implements the exact methods invoked by registerCqrsTools.
  const target = unsafeNarrow<McpRegistrationTarget>({
    registerTool(name: string, _config: { title?: string }, handler: RegisteredCqrsHandler) {
      handlers.set(name, handler);

      return {};
    },
    registerResource() {
      return {};
    },
  });

  // SAFETY: Test double implements the exact method invoked by registerCqrsTools.
  const workspaces = unsafeNarrow<WorkspaceRegistry>({
    async getWorkspace(id: string) {
      if (id !== workspace.id) throw new Error("Unknown workspace");

      return workspace;
    },
  });

  registerCqrsTools({ target, config, workspaces, registry, executions, queries, jobs });

  const executeHandler = handlers.get("execute")!;
  const queryHandler = handlers.get("query")!;

  const command = [
    "echo progress-start",
    "echo 'ERROR: transient boom happened'",
    "i=0; while [ $i -lt 60 ]; do echo \"line-$i-padding-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\"; i=$((i+1)); done",
    "echo progress-live-tail",
    "sleep 10",
  ].join("; ");

  const execResponse = await executeHandler(
    {
      workspace_id: workspace.id,
      code: `return (await tools.bash({ command: ${JSON.stringify(command)} })).result;`,
      yield_time_ms: 0,
    },
    { authInfo: { clientId: "caller-a" } },
  );

  const execParsed = cqrsExecResultSchema.parse(execResponse.structuredContent);
  const execId = execParsed.execution_id;

  assert.equal(execParsed.running, true);
  assert.match(execParsed.result, new RegExp(`^running: ${execId}`));

  // Poll briefly until the child process is active and has written progress-live-tail.
  const deadline = performance.now() + 5_000;
  let liveLog = await jobs.readLog(workspace, execId, "caller-a");

  while (performance.now() < deadline && !liveLog.text.includes("progress-live-tail")) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    liveLog = await jobs.readLog(workspace, execId, "caller-a");
  }

  assert.ok(liveLog.text.includes("progress-live-tail"), `expected live stdout, got: ${liveLog.text}`);
  assert.ok(
    liveLog.errorLines.some((line) => line.includes("ERROR: transient boom happened")),
    `expected extracted error line, got: ${JSON.stringify(liveLog.errorLines)}`,
  );

  // Caller isolation on readLog("exec_...").
  await assert.rejects(() => jobs.readLog(workspace, execId, "caller-b"), /does not exist/);

  // Check executionResponse structuredContent & resultText once active_process_ids is populated.
  const runningStatus = await jobs.getStatus(workspace, execId, "caller-a");

  assert.equal(runningStatus.running, true);
  assert.equal(runningStatus.log_available, true);
  assert.ok(runningStatus.active_process_ids && runningStatus.active_process_ids.length === 1);
  assert.match(runningStatus.summary ?? "", /^Running proc_\d+ \(\d+s\)$/);

  // wait returning done: false attaches bounded log_tail (<= 1536 bytes UTF-8).
  const waited = await jobs.wait(workspace, [execId], "caller-a", { yieldTimeMs: 50 });

  assert.equal(waited.done, false);
  assert.deepEqual(waited.running_ids, [execId]);
  assert.equal(waited.jobs.length, 1);

  const waitedJob = waited.jobs[0]!;

  assert.ok(waitedJob.log_tail && waitedJob.log_tail.length > 0, "expected log_tail on running execution");
  assert.ok(Buffer.byteLength(waitedJob.log_tail, "utf8") <= 1536, "expected log_tail <= 1536 bytes");
  assert.ok(waitedJob.log_tail.includes("progress-live-tail"));
  assert.match(waitedJob.summary ?? "", /^Running proc_\d+ \(\d+s\)$/);

  // Verify direct process wait also attaches log_tail.
  const owned = executions.ownedProcessSessionIds(workspace.id, execId, "caller-a");
  const procHandle = formatProcessHandle(owned.active[0]!);
  const procWaited = await jobs.wait(workspace, [procHandle], "caller-a", { yieldTimeMs: 0 });

  assert.equal(procWaited.done, false);
  assert.ok(procWaited.jobs[0]?.log_tail?.includes("progress-live-tail"));

  // Verify queryResponse and executionResponse report error text instead of "null".
  const failedQuery = await queryHandler(
    { workspace_id: workspace.id, code: "throw new Error('query exploded');" },
    { authInfo: { clientId: "caller-a" } },
  );

  assert.match(cqrsQueryResultSchema.parse(failedQuery.structuredContent).result, /^error: .*query exploded/);

  const failedExec = await executeHandler(
    { workspace_id: workspace.id, code: "throw new Error('exec exploded');" },
    { authInfo: { clientId: "caller-a" } },
  );

  assert.match(cqrsExecResultSchema.parse(failedExec.structuredContent).result, /^error: .*exec exploded/);

  await executions.cancel(workspace.id, execId, "caller-a");
});

test("agent snapshots and wait results preserve errorDetail and detail via formatAgentError", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-job-coord-agent-err-"));
  const workspace = testWorkspace(workDir);
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes);

  const client = agentClient({
    async get(agentId) {
      return Result.ok({
        ...failedAgentRecord(workspace, undefined, undefined),
        id: agentId,
        status: "running",
      });
    },
    async list() {
      return Result.ok([
        failedAgentRecord(workspace, "Provider call failed", "Quota exceeded (429)"),
        { ...failedAgentRecord(workspace, "Already includes detail", "includes detail"), id: "agt_dup02" },
      ]);
    },
    async listWorkflows() {
      return Result.ok([]);
    },
    async wait(agentIds): Promise<Result<LocalAgentWaitResult[], never>> {
      const id = agentIds[0];

      if (id === "agt_stop02") {
        return Result.ok([
          {
            id: "agt_stop02",
            status: "stopped",
            error: {
              code: "cancelled",
              message: "Stopped",
              retryable: false,
              detail: "User aborted",
            },
          },
        ]);
      }

      return Result.ok([
        {
          id: "agt_fail01",
          status: "failed",
          error: {
            code: "provider_error",
            message: "Turn failed",
            retryable: false,
            detail: "Upstream 503",
          },
        },
      ]);
    },
  });

  const agents = new AgentBridge({ config: testConfig(workDir), clientFactory: () => client });
  const coordinator = new JobCoordinator({ executions, processes, agents });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  const listed = await coordinator.list(workspace, "caller-a", { includeAgents: true });
  const byId = new Map(listed.map((job) => [job.id, job]));

  assert.equal(byId.get("agt_fail01")?.error, "Provider call failed: Quota exceeded (429)");
  assert.equal(byId.get("agt_dup02")?.error, "Already includes detail");

  const waitedFailed = await coordinator.wait(workspace, ["agt_fail01"], "caller-a", { yieldTimeMs: 1_000 });

  assert.equal(waitedFailed.done, true);
  assert.equal(waitedFailed.jobs[0]?.status, "failed");
  assert.equal(waitedFailed.jobs[0]?.error, "Turn failed: Upstream 503");

  const waitedStopped = await coordinator.wait(workspace, ["agt_stop02"], "caller-a", { yieldTimeMs: 1_000 });

  assert.equal(waitedStopped.done, true);
  assert.equal(waitedStopped.jobs[0]?.status, "cancelled");
  assert.equal(waitedStopped.jobs[0]?.error, "Stopped: User aborted");
});
