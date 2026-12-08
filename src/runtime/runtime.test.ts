import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Result } from "better-result";
import * as z from "zod/v4";
import { CodeModeExecutions } from "../code-mode-executions.js";
import { loadConfig } from "../config.js";
import type { LocalAgentTurnEvents, LocalAgentWaitResult } from "../local-agent-manager.js";
import type { LocalAgentRecord, LocalAgentWorkspaceScope } from "../local-agent-store.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { writeTestDevspaceConfig } from "../test-support/config.js";
import { textBlock } from "../tool-surfaces/shared.js";
import type { WorkflowRun } from "../workflow-types.js";
import type { Workspace } from "../workspaces.js";
import { AgentBridge, type AgentClientLike } from "../write-plane/agent-bridge.js";
import { CodeModeRegistry } from "./code-registry.js";
import { JobCoordinator } from "./job-coordinator.js";
import { QueryRunner } from "./query-runner.js";

function testWorkspace(root: string): Workspace {
  return {
    id: "ws_runtime_test",
    root,
    canonicalRoot: root,
    mode: "checkout",
    skills: [],
    skillDiagnostics: [],
    agentProfiles: [],
  };
}

test("CodeModeRegistry separates readOnlyHint tools for query plane from mutating tools", async () => {
  const registry = new CodeModeRegistry();
  let seenCaller: string | undefined;

  registry.registrationTarget.registerTool(
    "inspect_item",
    {
      title: "Inspect",
      description: "Read-only lookup",
      inputSchema: { workspace_id: z.string(), name: z.string() },
      outputSchema: { result: z.string(), ok: z.boolean() },
      annotations: { readOnlyHint: true },
    },
    async ({ name }, { authInfo }) => {
      seenCaller = authInfo?.clientId;

      return {
        content: [textBlock(`read:${name}`)],
        structuredContent: { result: `read:${name}`, ok: true },
      };
    },
  );

  registry.registrationTarget.registerTool(
    "mutate_item",
    {
      title: "Mutate",
      description: "Writes state",
      inputSchema: { workspace_id: z.string(), name: z.string() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ name }) => ({
      content: [textBlock(`wrote:${name}`)],
      structuredContent: { result: `wrote:${name}` },
    }),
  );

  registry.registrationTarget.registerTool(
    "unannotated_item",
    {
      title: "Unannotated",
      description: "Missing annotation defaults unsafe",
      inputSchema: { workspace_id: z.string() },
      outputSchema: { result: z.string() },
    },
    async () => ({
      content: [textBlock("unsafe")],
      structuredContent: { result: "unsafe" },
    }),
  );

  const queryTools = registry.queryTools("ws_1", "caller_a");
  const executeTools = registry.executeTools("ws_1", "caller_a");

  assert.deepEqual(queryTools.map((tool) => tool.name), ["inspect_item"]);
  assert.deepEqual(executeTools.map((tool) => tool.name), ["inspect_item", "mutate_item", "unannotated_item"]);

  assert.match(registry.querySignatures(), /inspect_item\(/);
  assert.doesNotMatch(registry.querySignatures(), /mutate_item\(/);
  assert.doesNotMatch(registry.querySignatures(), /unannotated_item\(/);
  assert.match(registry.executeSignatures(), /mutate_item\(/);

  const output = await queryTools[0]!.execute({ name: "alpha" }, { signal: new AbortController().signal });
  assert.deepEqual(output, { result: "read:alpha", ok: true });
  assert.equal(seenCaller, "caller_a");
});

test("QueryRunner runs read-only scripts synchronously and blocks access to mutating tools", async () => {
  const registry = new CodeModeRegistry();
  let mutatorCalled = false;

  registry.registrationTarget.registerTool(
    "ping",
    {
      title: "Ping",
      description: "Read-only ping",
      inputSchema: { workspace_id: z.string(), value: z.string() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ value }) => ({
      content: [textBlock(`pong:${value}`)],
      structuredContent: { result: `pong:${value}` },
    }),
  );

  registry.registrationTarget.registerTool(
    "nuke",
    {
      title: "Nuke",
      description: "Mutating action",
      inputSchema: { workspace_id: z.string() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async () => {
      mutatorCalled = true;

      return { content: [textBlock("boom")], structuredContent: { result: "boom" } };
    },
  );

  const runner = new QueryRunner({ defaultYieldMs: 5_000, maxYieldMs: 10_000 });

  const ok = await runner.run(
    registry,
    "ws_1",
    'const [a, b] = await Promise.all([tools.ping({ value: "x" }), tools.ping({ value: "y" })]); return `${a.result},${b.result}`;',
    { callerId: "caller_1" },
  );

  assert.equal(ok.status, "completed");
  assert.equal(ok.result, "pong:x,pong:y");

  const blocked = await runner.run(
    registry,
    "ws_1",
    "return await tools.nuke({});",
    { callerId: "caller_1" },
  );

  assert.equal(blocked.status, "failed");
  assert.equal(mutatorCalled, false);
});

test("JobCoordinator unifies executions, processes, and lazy agents across list, readLog, wait(any/all), and cancel", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-runtime-test-"));
  t.after(async () => rm(workDir, { recursive: true, force: true }));

  const workspace = testWorkspace(workDir);

  const env = writeTestDevspaceConfig(join(workDir, "config"), {
    storage: { stateDir: join(workDir, "state") },
    workspaces: { allowedRoots: [workDir] },
    subagents: {
      enabled: true,
      instructions: "on-demand",
      providers: [],
      sandboxFallback: "fail",
    },
  });

  const config = loadConfig(env);

  let factoryCalls = 0;
  let cancelledAgentId: string | undefined;

  const mockRecord: LocalAgentRecord = {
    id: "agt_mock1234",
    workspaceId: workspace.id,
    workspaceRoot: workspace.root,
    profileName: "reviewer",
    providerInstanceId: "codex",
    driver: "codex",
    writeMode: "read_only",
    status: "running",
    latestTurnId: "trn_1",
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
  };

  const mockClient: AgentClientLike = {
    start: async () => Result.ok(mockRecord),
    continue: async () => Result.ok(mockRecord),
    get: async (id: string, _scope: LocalAgentWorkspaceScope) => Result.ok({ ...mockRecord, id }),
    list: async () => Result.ok([mockRecord]),
    wait: async (ids: readonly string[]): ReturnType<AgentClientLike["wait"]> => {
      const results: LocalAgentWaitResult[] = ids.map((id) => ({
        id,
        status: "running",
        wait: "timeout",
      }));

      return Result.ok(results);
    },
    stopAgent: async (id: string) => {
      cancelledAgentId = id;

      return Result.ok({ ...mockRecord, id, status: "stopped" });
    },
    events: async (agentId: string): ReturnType<AgentClientLike["events"]> => {
      const events: LocalAgentTurnEvents = {
        agentId,
        turnId: "trn_1",
        status: "completed",
        events: [
          { type: "turn_started", turnId: "trn_1", seq: 1, at: "2026-12-08T00:00:00Z" },
          { type: "message", text: "error: sample diagnostic", turnId: "trn_1", seq: 2, at: "2026-12-08T00:00:01Z" },
          { type: "turn_completed", status: "completed", turnId: "trn_1", seq: 3, at: "2026-12-08T00:00:02Z" },
        ],
      };

      return Result.ok(events);
    },
    // SAFETY: Mock workflow object is unused by this test suite except when satisfying the structural interface.
    runWorkflow: async () => Result.ok({} as WorkflowRun),
    getWorkflow: async (id: string) => Result.ok({
      id,
      name: "wf",
      workspaceRoot: workspace.root,
      workspaceId: workspace.id,
      status: "completed",
      writeMode: "read_only",
      concurrency: 1,
      callCount: 0,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
    }),
    listWorkflows: async () => Result.ok([]),
    waitWorkflow: async (id: string) => Result.ok({
      id,
      name: "wf",
      workspaceRoot: workspace.root,
      workspaceId: workspace.id,
      status: "completed",
      writeMode: "read_only",
      concurrency: 1,
      callCount: 0,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
    }),
    cancelWorkflow: async (id: string) => Result.ok({
      id,
      name: "wf",
      workspaceRoot: workspace.root,
      workspaceId: workspace.id,
      status: "cancelled",
      writeMode: "read_only",
      concurrency: 1,
      callCount: 0,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
    }),
  };

  const processes = new ProcessSessionManager({
    logDir: join(workDir, "logs"),
    defaultExecYieldMs: 1_000,
    defaultPollYieldMs: 1_000,
    maxYieldMs: 10_000,
  });

  const executions = new CodeModeExecutions(processes, {
    defaultExecYieldMs: 1_000,
    defaultPollYieldMs: 1_000,
    maxYieldMs: 10_000,
  });

  const agents = new AgentBridge({
    config,
    clientFactory: () => {
      factoryCalls += 1;

      return mockClient;
    },
  });

  const coordinator = new JobCoordinator({
    executions,
    processes,
    agents,
    defaultWaitYieldMs: 5_000,
    maxWaitYieldMs: 10_000,
  });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
  });

  const registry = new CodeModeRegistry();
  const slowExec = await executions.start(registry, workspace.id, "while (true) {}", 0, "owner_1");
  assert.match(slowExec.execution_id, /^exec_/);

  const fastProc = await processes.start({
    workspaceId: workspace.id,
    callerId: "owner_1",
    cwd: workspace.root,
    command: "node -e \"setTimeout(() => { console.log('ok'); console.error('error: proc failed check'); }, 60)\"",
    yieldTimeMs: 0,
  });

  assert.ok(fastProc.sessionId);
  const procHandle = `proc_${fastProc.sessionId}`;

  // Listing without `includeAgents` must never instantiate the agent daemon client.
  const listedLocal = await coordinator.list(workspace, "owner_1");
  assert.equal(factoryCalls, 0);
  assert.deepEqual(listedLocal.map((job) => job.id).sort(), [slowExec.execution_id, procHandle].sort());

  // Cross-caller confinement is enforced across wait, readLog, and cancel.
  await assert.rejects(
    () => coordinator.wait(workspace, [procHandle], "intruder"),
    /does not exist for this caller/,
  );

  await assert.rejects(
    () => coordinator.cancel(workspace, [procHandle, slowExec.execution_id], "intruder"),
    /does not exist/,
  );

  // `wait(any)` returns as soon as the fast process exits without waiting for the infinite script.
  const anyWait = await coordinator.wait(workspace, [slowExec.execution_id, procHandle], "owner_1", {
    mode: "any",
    yieldTimeMs: 5_000,
  });

  assert.equal(anyWait.done, true);
  assert.equal(anyWait.mode, "any");
  assert.deepEqual(anyWait.completed_ids, [procHandle]);
  assert.deepEqual(anyWait.running_ids, [slowExec.execution_id]);

  // Process log reading extracts error lines cleanly.
  const procLog = await coordinator.readLog(workspace, procHandle, "owner_1");
  assert.match(procLog.text, /ok/);
  assert.ok(procLog.errorLines.some((line) => line.includes("error: proc failed check")));

  // Agent log reading lazily instantiates client only when inspecting an agent handle.
  const agentLog = await coordinator.readLog(workspace, "agt_mock1234", "owner_1");
  assert.equal(factoryCalls, 1);
  assert.match(agentLog.text, /sample diagnostic/);

  // Cancelling stops both remaining execution and mock agent.
  const cancelled = await coordinator.cancel(workspace, [slowExec.execution_id, "agt_mock1234"], "owner_1");
  assert.equal(cancelled.length, 2);
  assert.equal(cancelled[0]!.status, "cancelled");
  assert.equal(cancelled[1]!.status, "cancelled");
  assert.equal(cancelledAgentId, "agt_mock1234");
});
