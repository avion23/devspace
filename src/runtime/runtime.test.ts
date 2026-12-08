import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Result } from "better-result";
import * as z from "zod/v4";
import { CodeModeExecutions } from "./code-mode-executions.js";
import { loadConfig } from "../config.js";
import type { LocalAgentTurnEvents, LocalAgentWaitResult } from "../local-agent-manager.js";
import type { LocalAgentRecord, LocalAgentWorkspaceScope } from "../local-agent-store.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { writeTestDevspaceConfig } from "../test-support/config.js";
import { textBlock } from "../tool-surfaces/shared.js";
import type { WorkflowRun } from "../workflow-types.js";
import { WorkspaceRegistry, type Workspace } from "../workspaces.js";
import { registerReadPlaneTools } from "../read-plane/register.js";
import { registerWritePlaneTools } from "../write-plane/register.js";
import { AgentBridge, type AgentClientLike } from "./agent-bridge.js";
import { CodeModeRegistry } from "./code-registry.js";
import { JobCoordinator } from "./job-coordinator.js";
import { MAX_QUEUED_QUERIES, MAX_RUNNING_QUERIES, QueryRunner } from "./query-runner.js";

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
  assert.match(registry.executeOnlySignatures(), /mutate_item\(/);
  assert.match(registry.executeOnlySignatures(), /unannotated_item\(/);
  assert.doesNotMatch(registry.executeOnlySignatures(), /inspect_item\(/);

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

test("QueryRunner admits a bounded number of sandboxes; queued queries leave on abort or timeout without leaking a slot", async () => {
  const registry = new CodeModeRegistry();
  let holding = 0;
  let release = (): void => undefined;
  let markAllHolding = (): void => undefined;

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const allHolding = new Promise<void>((resolve) => {
    markAllHolding = resolve;
  });

  registry.registrationTarget.registerTool(
    "hold",
    {
      description: "Blocks until the test releases it.",
      inputSchema: { workspace_id: z.string() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: true },
    },
    async () => {
      if (++holding === MAX_RUNNING_QUERIES) markAllHolding();

      await held;

      return { content: [textBlock("released")], structuredContent: { result: "released" } };
    },
  );

  const runner = new QueryRunner({ defaultYieldMs: 30_000, maxYieldMs: 30_000 });
  const holdScript = "return (await tools.hold({})).result;";
  const running = Array.from({ length: MAX_RUNNING_QUERIES }, () => runner.run(registry, "ws", holdScript));

  await allHolding;
  assert.deepEqual(runner.admissionSnapshot(), { active: MAX_RUNNING_QUERIES, queued: 0, rejected: 0 });

  // A queued query whose caller goes away leaves the queue at once.
  const abandoned = new AbortController();
  const abandonedQuery = runner.run(registry, "ws", holdScript, { signal: abandoned.signal });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.admissionSnapshot().queued, 1);
  abandoned.abort();
  assert.deepEqual(await abandonedQuery, { status: "failed", error: "Query execution aborted." });
  assert.equal(runner.admissionSnapshot().queued, 0);

  // The timeout covers the wait for a sandbox: a queued query fails at its deadline without ever running.
  const startedAt = performance.now();
  const timedOut = await runner.run(registry, "ws", holdScript, { yieldTimeMs: 50 });

  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.error ?? "", /timed out after 50 ms waiting/);
  assert.ok(performance.now() - startedAt < 10_000);
  assert.equal(runner.admissionSnapshot().queued, 0);

  // A full queue is backpressure: the next caller is told to retry instead of waiting unboundedly.
  const crowd = new AbortController();
  const crowded = Array.from({ length: MAX_QUEUED_QUERIES }, () => runner.run(registry, "ws", holdScript, { signal: crowd.signal }));

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.admissionSnapshot().queued, MAX_QUEUED_QUERIES);

  const overflow = await runner.run(registry, "ws", holdScript);

  assert.equal(overflow.status, "failed");
  assert.match(overflow.error ?? "", /Retry shortly/);
  assert.equal(runner.admissionSnapshot().rejected, 1);
  crowd.abort();
  assert.ok((await Promise.all(crowded)).every((outcome) => outcome.status === "failed"));
  assert.equal(holding, MAX_RUNNING_QUERIES, "no queued query ever reached a tool");

  release();
  assert.ok((await Promise.all(running)).every((outcome) => outcome.status === "completed" && outcome.result === "released"));
  assert.deepEqual(runner.admissionSnapshot(), { active: 0, queued: 0, rejected: 1 });

  const afterwards = await runner.run(registry, "ws", "return 7;");

  assert.equal(afterwards.result, 7, "every slot was returned");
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

test("ProcessSessionManager.readOwnedLog handles > 2 * maxBytes UTF-8 multi-byte logs without replacement chars", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-utf8-log-"));
  t.after(async () => rm(workDir, { recursive: true, force: true }));

  const processes = new ProcessSessionManager({
    logDir: join(workDir, "logs"),
    defaultExecYieldMs: 2_000,
    defaultPollYieldMs: 2_000,
    maxYieldMs: 5_000,
  });

  t.after(async () => processes.shutdown());

  // 2000 copies of "é🚀" -> ~12KB log, yield immediately so session stays retained for waitOwned/readOwnedLog with maxBytes=2048.
  const started = await processes.start({
    workspaceId: "ws_utf8",
    callerId: "owner_utf8",
    cwd: workDir,
    command: "node -e \"setTimeout(() => process.stdout.write('é🚀'.repeat(2000) + '\\\\nTAIL_OK\\\\n'), 30)\"",
    yieldTimeMs: 0,
  });

  assert.equal(started.running, true);
  assert.ok(started.sessionId);

  const waited = await processes.waitOwned("ws_utf8", started.sessionId, 5_000, "owner_utf8");
  assert.equal(waited.running, false);

  const log = await processes.readOwnedLog("ws_utf8", started.sessionId, "owner_utf8", 2048);
  assert.match(log.text, /TAIL_OK/);
  assert.equal(log.text.includes("\ufffd"), false);
  assert.equal(log.truncated, true);
  assert.ok(log.totalBytes > 2048, "totalBytes reports the whole log, not the tail window");
  assert.ok(Buffer.byteLength(log.text, "utf8") <= 2048);
});

test("JobCoordinator handles wf_ workflow handles, wait(any) sibling rejection resilience, and caller AbortSignal", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-wf-wait-"));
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

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
  });

  const mockWorkflow: WorkflowRun = {
    id: "wf_runtime_1",
    name: "verify",
    workspaceRoot: workspace.root,
    workspaceId: workspace.id,
    status: "interrupted",
    writeMode: "read_only",
    concurrency: 1,
    callCount: 2,
    error: { code: "INTERRUPTED", message: "workflow interrupted", retryable: false },
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:01Z",
  };

  let waitAgentCalls = 0;

  const mockClient: AgentClientLike = {
    // SAFETY: Mock returns an empty unused LocalAgentRecord when start/continue are not exercised.
    start: async () => Result.ok({} as LocalAgentRecord),
    // SAFETY: Mock returns an empty unused LocalAgentRecord when start/continue are not exercised.
    continue: async () => Result.ok({} as LocalAgentRecord),
    get: async (id: string) => Result.ok({
      id,
      workspaceId: workspace.id,
      workspaceRoot: workspace.root,
      profileName: "reviewer",
      providerInstanceId: "codex",
      driver: "codex",
      writeMode: "read_only",
      status: "running",
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
    }),
    list: async () => Result.ok([]),
    wait: async () => {
      waitAgentCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw new Error("transient agentd wait failure");
    },
    stopAgent: async (id: string) => Result.ok({
      id,
      workspaceId: workspace.id,
      workspaceRoot: workspace.root,
      profileName: "reviewer",
      providerInstanceId: "codex",
      driver: "codex",
      writeMode: "read_only",
      status: "stopped",
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
    }),
    events: async (agentId: string) => Result.ok({ agentId, turnId: "trn_1", status: "completed", events: [] }),
    runWorkflow: async () => Result.ok(mockWorkflow),
    getWorkflow: async () => Result.ok(mockWorkflow),
    listWorkflows: async () => Result.ok([mockWorkflow]),
    waitWorkflow: async () => Result.ok(mockWorkflow),
    cancelWorkflow: async () => Result.ok({ ...mockWorkflow, status: "cancelled" }),
  };

  const agents = new AgentBridge({ config, clientFactory: () => mockClient });

  const coordinator = new JobCoordinator({
    executions,
    processes,
    agents,
    defaultWaitYieldMs: 2_000,
    maxWaitYieldMs: 5_000,
  });

  // `wf_` interrupted workflow maps to failed terminal snapshot.
  const wfWait = await coordinator.wait(workspace, ["wf_runtime_1"], "owner_1");
  assert.equal(wfWait.done, true);
  assert.equal(wfWait.jobs[0]!.status, "failed");
  assert.equal(wfWait.jobs[0]!.error, "workflow interrupted");

  const fastProc = await processes.start({
    workspaceId: workspace.id,
    callerId: "owner_1",
    cwd: workspace.root,
    command: "node -e \"setTimeout(() => console.log('win'), 20)\"",
    yieldTimeMs: 0,
  });

  const procHandle = `proc_${fastProc.sessionId}`;

  // `wait(mode: "any")` succeeds when proc completes even though sibling agent waiter fails transiently.
  const resilientAny = await coordinator.wait(workspace, ["agt_flaky", procHandle], "owner_1", {
    mode: "any",
    yieldTimeMs: 2_000,
  });

  assert.equal(resilientAny.done, true);
  assert.equal(waitAgentCalls, 1);
  assert.deepEqual(resilientAny.completed_ids, [procHandle]);
  assert.deepEqual(resilientAny.running_ids, ["agt_flaky"]);

  // Caller AbortSignal cancels QueryRunner cleanly without waiting for timeout.
  const registry = new CodeModeRegistry();
  const wsRegistry = new WorkspaceRegistry(config);
  registerReadPlaneTools({ target: registry.registrationTarget, workspaces: wsRegistry, jobs: coordinator, agents });
  registerWritePlaneTools({ target: registry.registrationTarget, workspaces: wsRegistry, agents });

  assert.ok(registry.queryTools(workspace.id).some((tool) => tool.name === "agent_targets"));
  assert.equal(registry.queryTools(workspace.id).some((tool) => tool.name === "agent_run"), false);
  assert.ok(registry.executeTools(workspace.id).some((tool) => tool.name === "agent_run"));
  assert.ok(registry.executeTools(workspace.id).some((tool) => tool.name === "workflow_run"));

  const runner = new QueryRunner({ defaultYieldMs: 5_000, maxYieldMs: 10_000 });
  const abortController = new AbortController();
  abortController.abort();
  const abortedQuery = await runner.run(registry, workspace.id, "return 1;", { signal: abortController.signal });
  assert.equal(abortedQuery.status, "failed");
  assert.match(abortedQuery.error ?? "", /aborted/i);
});
