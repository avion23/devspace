import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Result } from "better-result";
import * as z from "zod/v4";
import { CodeModeExecutions } from "./code-mode-executions.js";
import { loadConfig, type ServerConfig } from "../config.js";
import type { LocalAgentTurnEvents, LocalAgentWaitResult } from "../local-agent-manager.js";
import type { LocalAgentRecord, LocalAgentWorkspaceScope } from "../local-agent-store.js";
import { isFunctionValue, isJsonNumber, isJsonString, optionalFields, type JsonObject, type WireInput } from "../json-value.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { unsafeNarrow } from "../unsafe-narrow.js";
import { writeTestDevspaceConfig } from "../test-support/config.js";
import { logToolCall, planeToolLogger, textBlock } from "../tool-surfaces/shared.js";
import { registerClaudeTools } from "../tool-surfaces/claude.js";
import { WorkflowError, type WorkflowRun } from "../workflow-types.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry, type Workspace } from "../workspaces.js";
import { registerReadPlaneTools } from "../read-plane/register.js";
import { registerWritePlaneTools } from "../write-plane/register.js";
import { registerCqrsTools } from "../mcp/cqrs-tools.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { AgentBridge, AgentBridgeError, type AgentClientLike } from "./agent-bridge.js";
import { CodeModeRegistry } from "./code-registry.js";
import { JobCoordinator } from "./job-coordinator.js";
import { loadCachedCodemodeRuntime } from "./quickjs-wasm.js";
import { annotateScriptError } from "./quickjs-error-hint.js";
import { MAX_QUEUED_QUERIES, MAX_RUNNING_QUERIES, QUERY_DRAIN_GRACE_MS, QueryRunner } from "./query-runner.js";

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

function subagentsTestConfig(workDir: string, logging?: Partial<ServerConfig["logging"]>): ServerConfig {
  return loadConfig(writeTestDevspaceConfig(join(workDir, "config"), {
    storage: { stateDir: join(workDir, "state") },
    workspaces: { allowedRoots: [workDir] },
    subagents: { enabled: true, instructions: "on-demand", providers: [], sandboxFallback: "fail" },
    ...optionalFields(logging ? { logging } : undefined),
  }));
}

/** A daemon client whose every operation fails unless the test overrides it. */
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

async function coordinatorFixture(t: test.TestContext, client: AgentClientLike) {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-coordinator-test-"));
  const workspace = testWorkspace(workDir);
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes);
  const agents = new AgentBridge({ config: subagentsTestConfig(workDir), clientFactory: () => client });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  return { workspace, processes, coordinator: new JobCoordinator({ executions, processes, agents }) };
}

function listedAgent(workspace: Workspace): LocalAgentRecord {
  return {
    id: "agt_listed01",
    workspaceId: workspace.id,
    workspaceRoot: workspace.root,
    profileName: "reviewer",
    providerInstanceId: "codex",
    driver: "codex",
    writeMode: "read_only",
    status: "running",
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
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

test("JobCoordinator.list with includeAgents returns agents when the daemon has workflows disabled", async (t) => {
  let workflowListings = 0;

  const fixture = await coordinatorFixture(t, agentClient({
    list: async (scope) => Result.ok([listedAgent(testWorkspace(scope.workspaceRoot))]),
    listWorkflows: async () => {
      workflowListings += 1;

      return Result.err(new WorkflowError("WORKFLOWS_UNAVAILABLE", "Workflows are experimental and disabled in this daemon."));
    },
  }));

  const listed = await fixture.coordinator.list(fixture.workspace, "owner_1", { includeAgents: true });

  assert.equal(workflowListings, 1, "the daemon was asked, and its refusal was read as no workflows");
  assert.deepEqual(listed.map((job) => [job.id, job.kind, job.status]), [["agt_listed01", "agent", "running"]]);
});

test("JobCoordinator.list still fails on every daemon error other than disabled workflows", async (t) => {
  const agentsOk: AgentClientLike["list"] = async () => Result.ok([]);

  const storeFailure = await coordinatorFixture(t, agentClient({
    list: agentsOk,
    listWorkflows: async () => Result.err(new WorkflowError("WORKFLOW_STORE_FAILED", "Workflow store is unreadable.")),
  }));

  await assert.rejects(
    () => storeFailure.coordinator.list(storeFailure.workspace, "owner_1", { includeAgents: true }),
    (error: Error) => {
      assert.ok(error instanceof AgentBridgeError);
      assert.equal(error.code, "WORKFLOW_STORE_FAILED");
      assert.equal(error.message, "Workflow store is unreadable.");

      return true;
    },
  );

  // An error that only mentions the code in its message carries no daemon code and is not absorbed.
  const uncoded = await coordinatorFixture(t, agentClient({
    list: agentsOk,
    listWorkflows: async () => {
      throw new Error("WORKFLOWS_UNAVAILABLE");
    },
  }));

  await assert.rejects(
    () => uncoded.coordinator.list(uncoded.workspace, "owner_1", { includeAgents: true }),
    /^Error: WORKFLOWS_UNAVAILABLE$/,
  );

  // Disabled workflows never excuse a failing agent listing.
  const agentsDown = await coordinatorFixture(t, agentClient({
    list: async () => {
      throw new Error("agentd is unreachable");
    },
    listWorkflows: async () => Result.err(new WorkflowError("WORKFLOWS_UNAVAILABLE", "Workflows are disabled.")),
  }));

  await assert.rejects(
    () => agentsDown.coordinator.list(agentsDown.workspace, "owner_1", { includeAgents: true }),
    /agentd is unreachable/,
  );
});

test("JobCoordinator.cancel returns a process handle as cancelled and no longer running", { skip: process.platform === "win32" }, async (t) => {
  const { coordinator, processes, workspace } = await coordinatorFixture(t, agentClient({}));

  const started = await processes.start({
    workspaceId: workspace.id,
    callerId: "owner_1",
    cwd: workspace.root,
    command: "sleep 30",
    yieldTimeMs: 0,
  });

  assert.equal(started.running, true);

  const handle = `proc_${started.sessionId}`;

  await assert.rejects(() => coordinator.cancel(workspace, [handle], "intruder"), /does not exist for this caller/);
  assert.equal((await coordinator.getStatus(workspace, handle, "owner_1")).running, true, "a refused cancel stops nothing");

  const startedAt = performance.now();
  const cancelled = await coordinator.cancel(workspace, [handle], "owner_1");
  const elapsedMs = performance.now() - startedAt;

  assert.deepEqual(cancelled.map((job) => [job.id, job.status, job.running]), [[handle, "cancelled", false]]);
  assert.ok(elapsedMs < 1_000, `cancel settled in ${Math.round(elapsedMs)}ms`);

  // The session is retained after exit: status and a repeated cancel report the same terminal state.
  const status = await coordinator.getStatus(workspace, handle, "owner_1");

  assert.deepEqual([status.status, status.running], ["cancelled", false]);
  assert.deepEqual(
    (await coordinator.cancel(workspace, [handle], "owner_1")).map((job) => [job.status, job.running]),
    [["cancelled", false]],
  );
});

test("JobCoordinator.cancel outlasts a process that ignores SIGTERM, and never relabels a finished one", { skip: process.platform === "win32" }, async (t) => {
  const { coordinator, processes, workspace } = await coordinatorFixture(t, agentClient({}));

  const stubborn = await processes.start({
    workspaceId: workspace.id,
    callerId: "owner_1",
    cwd: workspace.root,
    command: "trap '' TERM; echo armed; while true; do sleep 0.1; done",
    yieldTimeMs: 0,
  });

  const stubbornHandle = `proc_${stubborn.sessionId}`;

  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await coordinator.readLog(workspace, stubbornHandle, "owner_1")).text.includes("armed")) break;

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const startedAt = performance.now();
  const [killed] = await coordinator.cancel(workspace, [stubbornHandle], "owner_1");
  const elapsedMs = performance.now() - startedAt;

  assert.deepEqual([killed!.status, killed!.running], ["cancelled", false]);
  assert.ok(elapsedMs >= 900 && elapsedMs < 4_000, `SIGKILL escalation settled in ${Math.round(elapsedMs)}ms`);

  // Cancelling a process that already failed on its own changes nothing about its outcome.
  const failed = await processes.start({
    workspaceId: workspace.id,
    callerId: "owner_1",
    cwd: workspace.root,
    command: "sleep 0.05; exit 3",
    yieldTimeMs: 0,
  });

  const failedHandle = `proc_${failed.sessionId}`;

  await coordinator.wait(workspace, [failedHandle], "owner_1", { yieldTimeMs: 5_000 });

  const [alreadyFailed] = await coordinator.cancel(workspace, [failedHandle], "owner_1");

  assert.deepEqual([alreadyFailed!.status, alreadyFailed!.running, alreadyFailed!.exit_code], ["failed", false, 3]);
});

test("plane tools log one tool_call per inner call with safe metadata and never the secret arguments", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-plane-log-test-"));
  const repoDir = join(workDir, "repo");
  const secret = "SECRET_TOKEN_9f3a7c";

  await mkdir(join(repoDir, "src"), { recursive: true });
  await writeFile(join(repoDir, "src", "a.ts"), `export const token = "${secret}";\n`);

  const config = subagentsTestConfig(workDir, { level: "info", format: "json", toolCalls: true });
  const workspaces = new WorkspaceRegistry(config);
  const { workspace } = await workspaces.openWorkspace({ path: repoDir });
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes);

  const agents = new AgentBridge({
    config,
    clientFactory: () => agentClient({
      start: async (input) => {
        if (input.agentId?.includes("json-echo")) throw new Error(`Provider rejected the brief as JSON: ${JSON.stringify(input.prompt)}`);

        throw new Error(`Provider rejected the brief: ${input.prompt}`);
      },
    }),
  });

  const jobs = new JobCoordinator({ executions, processes, agents });
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn };
  const capture = (...args: WireInput[]): void => { lines.push(args.map(String).join(" ")); };

  console.log = capture;
  console.warn = capture;

  t.after(async () => {
    console.log = original.log;
    console.warn = original.warn;
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  const registerPlanes = (planeConfig: ServerConfig | undefined): CodeModeRegistry => {
    const registry = new CodeModeRegistry();
    const logging = planeConfig ? { config: planeConfig } : {};

    registerReadPlaneTools({ target: registry.registrationTarget, workspaces, jobs, agents, ...logging });
    registerWritePlaneTools({ target: registry.registrationTarget, workspaces, agents, ...logging });

    return registry;
  };

  const call = async (registry: CodeModeRegistry, name: string, args: JsonObject): Promise<WireInput> => {
    const tool = registry.executeTools(workspace.id, "owner_1").find((entry) => entry.name === name);

    assert.ok(tool, `${name} is registered`);

    return tool.execute(args, { signal: new AbortController().signal });
  };

  const logged = registerPlanes(config);

  // SAFETY: A search result is shaped by the tool's output schema.
  const found = unsafeNarrow<{ matches: Array<{ path: string }> }>(
    await call(logged, "search", { pattern: secret, literal: true, path: "src" }),
  );

  assert.deepEqual(found.matches.map((match) => match.path), ["src/a.ts"]);
  await call(logged, "list", { path: "src" });
  await call(logged, "job_list", {});
  await assert.rejects(() => call(logged, "search", { pattern: `(${secret}[` }), new RegExp(secret), "the caller still sees the real error");
  await assert.rejects(() => call(logged, "job_status", { id: "proc_424242" }), /Unknown process session: 424242/);
  await assert.rejects(() => call(logged, "git_read", { op: "show" }), /not a git repository/);
  await assert.rejects(() => call(logged, "agent_run", { target: "reviewer", prompt: `use ${secret}` }), new RegExp(secret));

  const toolCalls = lines.flatMap((line) => {
    try {
      // SAFETY: JSON log lines are objects.
      return [JSON.parse(line) as JsonObject];
    } catch {
      return [];
    }
  }).filter((entry) => entry.event === "tool_call");

  const outcome = (tool: string, success: boolean) => toolCalls.filter((entry) => entry.tool === tool && entry.success === success);

  assert.deepEqual(toolCalls.map((entry) => entry.tool), ["search", "list", "job_list", "search", "job_status", "git_read", "agent_run"]);
  assert.ok(toolCalls.every((entry) => entry.workspaceId === workspace.id && isJsonNumber(entry.durationMs)));
  assert.equal(outcome("search", true)[0]!.path, "src");
  assert.equal(outcome("list", true)[0]!.path, "src");
  assert.equal(outcome("job_list", true).length, 1);
  assert.match(String(outcome("search", false)[0]!.error), /\[redacted\]/);
  assert.equal(outcome("job_status", false)[0]!.id, "proc_424242");
  assert.match(String(outcome("job_status", false)[0]!.error), /Unknown process session: 424242/);
  assert.equal(outcome("git_read", false)[0]!.op, "show");
  assert.equal(outcome("agent_run", false)[0]!.target, "reviewer");
  assert.equal(String(outcome("agent_run", false)[0]!.error), "Provider rejected the brief: [redacted]");

  for (const entry of toolCalls) {
    assert.equal("pattern" in entry || "prompt" in entry || "glob" in entry, false, "argument fields outside the safe set are never logged");
  }

  assert.equal(lines.some((line) => line.includes(secret)), false, "no log line carries the secret pattern or prompt");

  // A short argument is cut only where it stands alone, so it cannot shred the words of the message,
  // and one argument never rewrites the placeholder left for another.
  lines.length = 0;
  await assert.rejects(() => call(logged, "agent_run", { target: "reviewer", prompt: "e", model: "r" }), /brief: e$/);
  await assert.rejects(() => call(logged, "agent_run", { target: "reviewer", prompt: "pw" }), /brief: pw$/);
  await assert.rejects(() => call(logged, "agent_run", { target: "reviewer", prompt: "abcdefgh", model: "red" }), /brief: abcdefgh$/);
  // An escaped echo of a multi-line value is cut too.
  await assert.rejects(
    () => call(logged, "agent_run", { target: "reviewer", prompt: "line one\nline \"two\"", request_id: "json-echo" }),
    /line one/,
  );
  assert.deepEqual(lines.map((line) => JSON.parse(line).error), [
    "Provider rejected the brief: [redacted]",
    "Provider rejected the brief: [redacted]",
    "Provider rejected the brief: [redacted]",
    "Provider rejected the brief as JSON: \"[redacted]\"",
  ]);

  // Without a config the planes run unlogged, as unit-test callers register them.
  lines.length = 0;
  await call(registerPlanes(undefined), "list", {});
  assert.deepEqual(lines, []);
});

test("loadCachedCodemodeRuntime shares a single cached runtime promise", async () => {
  const first = loadCachedCodemodeRuntime();
  const second = loadCachedCodemodeRuntime();

  assert.equal(first, second);
  const resolved = await first;

  assert.equal(isFunctionValue(resolved.CodemodeSandbox), true);
  assert.ok(resolved.wasm);
});

test("CodeModeRegistry.bind formats actionable schema errors without echoing argument values", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-schema-err-test-"));
  const repoDir = join(workDir, "repo");

  await mkdir(repoDir, { recursive: true });

  const config = subagentsTestConfig(workDir);
  const workspaces = new WorkspaceRegistry(config);
  const { workspace } = await workspaces.openWorkspace({ path: repoDir });
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes);
  const agents = new AgentBridge({ config, clientFactory: () => agentClient({}) });
  const jobs = new JobCoordinator({ executions, processes, agents });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  const registry = new CodeModeRegistry();

  registerReadPlaneTools({ target: registry.registrationTarget, workspaces, jobs, agents });
  registerClaudeTools({ server: registry.registrationTarget, config, workspaces, processSessions: processes, inCodeMode: true });

  const searchTool = registry.queryTools(workspace.id).find((tool) => tool.name === "search");
  const editTool = registry.executeTools(workspace.id).find((tool) => tool.name === "edit");

  assert.ok(searchTool);
  assert.ok(editTool);

  const signal = new AbortController().signal;

  await assert.rejects(
    async () => searchTool.execute({ query: "secret-search-foo" }, { signal }),
    (error: Error) => {
      assert.match(error.message, /^tools\.search invalid arguments:/);
      assert.match(error.message, /Unexpected argument\(s\): query\./);
      assert.match(error.message, /Valid keys: .*pattern \(required\)/);
      assert.equal(error.message.includes("secret-search-foo"), false);

      return true;
    },
  );

  await assert.rejects(
    async () => editTool.execute({ path: "secret-path/a.ts", old_text: "secret-old-x", new_text: "secret-new-y" }, { signal }),
    (error: Error) => {
      assert.match(error.message, /^tools\.edit invalid arguments:/);
      assert.match(error.message, /Unexpected argument\(s\): old_text, new_text\./);
      assert.match(error.message, /Valid keys: path \(required\), edits \(required\)\./);
      assert.equal(error.message.includes("secret-path/a.ts"), false);
      assert.equal(error.message.includes("secret-old-x"), false);
      assert.equal(error.message.includes("secret-new-y"), false);

      return true;
    },
  );

  // An own enumerable `__proto__` property from JSON.parse is reported as an unexpected key without leaking its value.
  // SAFETY: JSON.parse returns a plain object with own `__proto__` property.
  const protoPayload = JSON.parse('{"__proto__":"secret-proto-value"}') as JsonObject;

  await assert.rejects(
    async () => searchTool.execute(protoPayload, { signal }),
    (error: Error) => {
      assert.match(error.message, /Unexpected argument\(s\): __proto__\./);
      assert.equal(error.message.includes("secret-proto-value"), false);

      return true;
    },
  );

  const listTool = registry.queryTools(workspace.id).find((tool) => tool.name === "list");

  assert.ok(listTool);

  for (const badValue of ["secret-string-arg", ["secret-array-arg"]] as const) {
    await assert.rejects(
      async () => listTool.execute(badValue, { signal }),
      (error: Error) => {
        assert.match(error.message, /^tools\.list invalid arguments: Expected an arguments object\./);
        assert.match(error.message, /Valid keys: path, max_depth, max_entries, include_hidden\./);
        assert.equal(error.message.includes("secret-"), false);

        return true;
      },
    );
  }

  assert.ok(await listTool.execute(undefined, { signal }));
  assert.ok(await listTool.execute({}, { signal }));
});

test("QueryRunner drains abortable inner calls and logs aborted siblings at debug level", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-query-drain-test-"));
  const config = subagentsTestConfig(workDir, { level: "debug", format: "json", toolCalls: true });
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn };
  const capture = (...args: WireInput[]): void => { lines.push(args.map(String).join(" ")); };

  console.log = capture;
  console.warn = capture;

  t.after(async () => {
    console.log = original.log;
    console.warn = original.warn;
    await rm(workDir, { recursive: true, force: true });
  });

  const registry = new CodeModeRegistry();
  const logged = planeToolLogger(config);
  let markSiblingStarted = (): void => undefined;

  const siblingStarted = new Promise<void>((resolve) => {
    markSiblingStarted = resolve;
  });

  let drained = false;

  registry.registrationTarget.registerTool(
    "slow_sibling",
    {
      description: "Waits for abort and drains asynchronously",
      inputSchema: { workspace_id: z.string() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: true },
    },
    logged("slow_sibling", () => ({}), async (_args, { signal }) => {
      markSiblingStarted();

      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();

          return;
        }

        signal.addEventListener("abort", () => resolve(), { once: true });
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      drained = true;

      throw new Error("sibling aborted");
    }),
  );

  registry.registrationTarget.registerTool(
    "fast_fail",
    {
      description: "Fails once slow_sibling is running",
      inputSchema: { workspace_id: z.string() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: true },
    },
    logged("fast_fail", () => ({}), async () => {
      await siblingStarted;

      throw new Error("boom");
    }),
  );

  assert.equal(QUERY_DRAIN_GRACE_MS, 250);

  const runner = new QueryRunner({ defaultYieldMs: 5_000, maxYieldMs: 10_000 });
  const result = await runner.run(registry, "ws", "return await Promise.all([tools.slow_sibling({}), tools.fast_fail({})]);");

  assert.equal(result.status, "failed");
  assert.equal(drained, true, "QueryRunner waited for abortable in-flight call cleanup before resolving");

  const toolCalls = lines.flatMap((line) => {
    try {
      // SAFETY: JSON log lines are objects.
      return [JSON.parse(line) as JsonObject];
    } catch {
      return [];
    }
  }).filter((entry) => entry.event === "tool_call");

  const fastEntry = toolCalls.find((entry) => entry.tool === "fast_fail");
  const slowEntry = toolCalls.find((entry) => entry.tool === "slow_sibling");

  assert.ok(fastEntry);
  assert.equal(fastEntry.level, "warn");
  assert.equal(fastEntry.success, false);
  assert.equal("cancelled" in fastEntry, false);

  assert.ok(slowEntry);
  assert.equal(slowEntry.level, "debug");
  assert.equal(slowEntry.success, false);
  assert.equal(slowEntry.cancelled, true);
});

test("logToolCall bounds errors to <= 240 single-line characters via errorPreview", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-log-preview-test-"));
  const config = subagentsTestConfig(workDir, { level: "info", format: "json", toolCalls: true });
  const lines: string[] = [];
  const originalWarn = console.warn;

  console.warn = (...args: WireInput[]): void => { lines.push(args.map(String).join(" ")); };

  t.after(async () => {
    console.warn = originalWarn;
    await rm(workDir, { recursive: true, force: true });
  });

  logToolCall(config, {
    tool: "bash",
    success: false,
    durationMs: 15,
    error: `line 1\nline 2\t${"x".repeat(400)}`,
  });

  assert.equal(lines.length, 1);

  // SAFETY: JSON log lines are objects.
  const entry = JSON.parse(lines[0]!) as JsonObject;

  assert.equal(entry.level, "warn");
  assert.equal(isJsonString(entry.error), true);
  assert.ok(String(entry.error).length <= 240);
  assert.equal(String(entry.error).length, 240);
  assert.equal(String(entry.error).endsWith("..."), true);
  assert.equal(/[\r\n\t]/.test(String(entry.error)), false);
  assert.equal(String(entry.error).startsWith("line 1 line 2 "), true);
});

test("CodeModeRegistry compactSummary, searchToolsGlobal plane isolation, and nested error Signature", async () => {
  const registry = new CodeModeRegistry();

  registry.registrationTarget.registerTool(
    "git_read",
    {
      description: "Read repository git state.",
      inputSchema: {
        workspace_id: z.string(),
        op: z.enum(["status", "diff", "log", "branch", "show", "worktree_list"]),
        ref: z.string().optional(),
        path: z.string().optional(),
        staged: z.boolean().optional(),
        limit: z.number().optional(),
        stat_only: z.boolean().optional(),
      },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: true },
    },
    async () => ({ content: [], structuredContent: { result: "ok" } }),
  );

  registry.registrationTarget.registerTool(
    "edit",
    {
      description: "Edit a workspace file.",
      inputSchema: {
        workspace_id: z.string(),
        path: z.string(),
        edits: z.array(z.object({ old_text: z.string(), new_text: z.string() })).min(1),
      },
      outputSchema: { status: z.string() },
      annotations: { readOnlyHint: false },
    },
    async () => ({ content: [], structuredContent: { status: "applied" } }),
  );

  assert.equal(
    registry.compactSummary("query"),
    "git_read({op:'status'|'diff'|'log'|'branch'|'show'|'worktree_list',ref?,path?,staged?,limit?,stat_only?})",
  );
  assert.equal(
    registry.compactSummary("execute"),
    "edit({path,edits:[{old_text,new_text}]})",
  );

  const querySearch = registry.searchToolsGlobal("query");
  const allMatches = await querySearch.execute(undefined, { signal: new AbortController().signal });
  const editMatches = await querySearch.execute("edit", { signal: new AbortController().signal });
  const gitMatches = await querySearch.execute("worktree_list", { signal: new AbortController().signal });

  assert.equal(Array.isArray(allMatches) && allMatches.length, 1);
  assert.deepEqual(editMatches, []);
  assert.equal(Array.isArray(gitMatches) && gitMatches.length, 1);

  const editTool = registry.executeTools("ws").find((tool) => tool.name === "edit")!;

  await assert.rejects(
    async () => await editTool.execute({ path: "a.ts", bad_key: 1 }, { signal: new AbortController().signal }),
    (error: WireInput) => (
      error instanceof Error
      && error.message.startsWith("tools.edit invalid arguments: ")
      && error.message.includes("Unexpected argument(s): bad_key.")
      && error.message.includes("Valid keys: ")
      && error.message.endsWith("Signature: tools.edit({path,edits:[{old_text,new_text}]})")
    ),
  );

  const runner = new QueryRunner({ defaultYieldMs: 5_000, maxYieldMs: 10_000 });
  const runResult = await runner.run(registry, "ws", 'return await searchTools("git");');

  assert.equal(runResult.status, "completed");
  assert.deepEqual(runResult.result, [
    {
      name: "git_read",
      signature: "tools.git_read({op:'status'|'diff'|'log'|'branch'|'show'|'worktree_list',ref?,path?,staged?,limit?,stat_only?})",
      description: "Read repository git state.",
    },
  ]);
});

test("annotateScriptError appends hints only for template-literal, octal, and NUL errors", () => {
  const templateErr = "expected '}' after template expression";
  const octalErr = "Octal escape sequences are not allowed in template strings";
  const nulErr = "Command must not contain NUL bytes.";
  const unrelatedErr = "ReferenceError: foo is not defined";

  const annotatedTemplate = annotateScriptError(templateErr);
  assert.ok(annotatedTemplate.startsWith(templateErr));
  assert.ok(annotatedTemplate.includes("String.raw"));

  const annotatedOctal = annotateScriptError(octalErr);
  assert.ok(annotatedOctal.startsWith(octalErr));
  assert.ok(annotatedOctal.includes("backtick"));

  const annotatedNul = annotateScriptError(nulErr);
  assert.ok(annotatedNul.startsWith(nulErr));
  assert.ok(annotatedNul.includes("NUL byte"));

  assert.equal(annotateScriptError(unrelatedErr), unrelatedErr);
});

test("claude edit tool rewrites camelCase oldText/newText in error responses", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-edit-rewrite-test-"));

  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  await writeFile(join(workDir, "oldText.txt"), "alpha\nhello world\nhello world\n", "utf8");

  const config = subagentsTestConfig(workDir);
  const workspace = testWorkspace(workDir);

  const workspaces = {
    getWorkspace: async () => workspace,
    resolvePath: async (_ws: Workspace, rel: string) => join(workDir, rel),
  };

  const registry = new CodeModeRegistry();

  registerClaudeTools({
    server: unsafeNarrow<Parameters<typeof registerClaudeTools>[0]["server"]>(registry.registrationTarget),
    config,
    workspaces: unsafeNarrow<WorkspaceRegistry>(workspaces),
    processSessions: unsafeNarrow<ProcessSessionManager>({}),
    inCodeMode: true,
  });

  const editTool = registry.executeTools(workspace.id).find((tool) => tool.name === "edit")!;
  const signal = new AbortController().signal;

  const expectRewritten = async (edits: Array<{ old_text: string; new_text: string }>, pattern: RegExp) => {
    await assert.rejects(
      async () => await editTool.execute({ path: "oldText.txt", edits }, { signal }),
      (error: WireInput) => {
        if (!(error instanceof Error)) return false;
        assert.match(error.message, pattern);
        const withoutFilename = error.message.replaceAll("oldText.txt", "");
        assert.doesNotMatch(withoutFilename, /\boldText\b/);
        assert.doesNotMatch(withoutFilename, /\bnewText\b/);
        assert.match(error.message, /oldText\.txt/);

        return true;
      },
    );
  };

  // Single edit not found
  await expectRewritten(
    [{ old_text: "not present", new_text: "replacement" }],
    /The old_text must match exactly/,
  );

  // Multi-edit not found (edits[1])
  await expectRewritten(
    [
      { old_text: "alpha", new_text: "beta" },
      { old_text: "missing", new_text: "replacement" },
    ],
    /Could not find edits\[1\].*The old_text must match exactly/,
  );

  // Multi-edit duplicate
  await expectRewritten(
    [
      { old_text: "hello world", new_text: "hi" },
      { old_text: "world\nhello", new_text: "x" },
    ],
    /Each old_text must be unique/,
  );

  // Single edit empty old_text
  await expectRewritten(
    [{ old_text: "", new_text: "replacement" }],
    /^old_text must not be empty/,
  );

  // Multi-edit empty old_text
  await expectRewritten(
    [
      { old_text: "alpha", new_text: "beta" },
      { old_text: "", new_text: "replacement" },
    ],
    /edits\[1\]\.old_text must not be empty/,
  );
});

test("claude bash tool rejects millisecond timeout with seconds message and omits write_stdin in Code Mode", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-bash-timeout-test-"));

  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const config = subagentsTestConfig(workDir);
  const workspace = testWorkspace(workDir);

  const workspaces = unsafeNarrow<WorkspaceRegistry>({
    getWorkspace: async () => workspace,
    resolveWorkingDirectory: async () => workDir,
  });

  const registry = new CodeModeRegistry();
  registerClaudeTools({
    server: unsafeNarrow<Parameters<typeof registerClaudeTools>[0]["server"]>(registry.registrationTarget),
    config,
    workspaces,
    processSessions: unsafeNarrow<ProcessSessionManager>({}),
    inCodeMode: true,
  });

  const bashTool = registry.executeTools(workspace.id).find((tool) => tool.name === "bash")!;

  await assert.rejects(
    async () => await bashTool.execute({ command: "echo hi", timeout: 60_000 }, { signal: new AbortController().signal }),
    (error: WireInput) => (
      error instanceof Error
      && error.message.includes("timeout is in seconds")
      && error.message.includes("not milliseconds")
    ),
  );

  const timeoutDescription = unsafeNarrow<JsonObject>(bashTool.inputSchema).properties;
  const timeoutSchema = unsafeNarrow<JsonObject>(unsafeNarrow<JsonObject>(timeoutDescription).timeout);
  assert.doesNotMatch(String(timeoutSchema.description ?? ""), /write_stdin/);
});

test("wait and cancel work for exec/proc handles after workspace directory is removed, while query/execute/symlink-swap still reject", async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), "devspace-deleted-ws-test-"));
  const workDir = join(baseDir, "project");
  const swappedTarget = join(baseDir, "other");
  await mkdir(workDir);
  await mkdir(swappedTarget);

  const config = loadConfig(writeTestDevspaceConfig(join(baseDir, "config"), {
    workspaces: { allowedRoots: [baseDir] },
    storage: { stateDir: join(baseDir, "state") },
  }));

  const store = new SqliteWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, store);
  const processes = new ProcessSessionManager({ logDir: join(baseDir, "logs") });
  const executions = new CodeModeExecutions(processes);
  const queries = new QueryRunner();
  const jobs = new JobCoordinator({ executions, processes });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    store.close();
    await rm(baseDir, { recursive: true, force: true });
  });

  const opened = await workspaces.openWorkspace({ path: workDir, mode: "checkout" });
  const workspaceId = opened.workspace.id;
  const registry = new CodeModeRegistry();
  registerReadPlaneTools({ target: registry.registrationTarget, workspaces, jobs });
  registerClaudeTools({
    server: unsafeNarrow<Parameters<typeof registerClaudeTools>[0]["server"]>(registry.registrationTarget),
    config,
    workspaces,
    processSessions: processes,
    inCodeMode: true,
  });

  type ToolHandler = (input: JsonObject, extra: { authInfo?: { clientId?: string }; signal: AbortSignal }) => Promise<{ structuredContent?: JsonObject }>;

  const handlers = new Map<string, ToolHandler>();

  const target: McpRegistrationTarget = {
    registerTool: unsafeNarrow<McpRegistrationTarget["registerTool"]>((name: string, _def: JsonObject, handler: ToolHandler) => {
      handlers.set(name, handler);

      return undefined;
    }),
    registerResource: unsafeNarrow<McpRegistrationTarget["registerResource"]>(() => undefined),
  };

  registerCqrsTools({ target, config, workspaces, registry, executions, queries, jobs });

  const started = await executions.start(
    registry,
    workspaceId,
    'const r = await tools.bash({ command: "sleep 30", yield_time_ms: 0 }); return r.job_id;',
    5_000,
    "caller-1",
  );

  assert.equal(started.status, "completed", started.error);
  const procHandle = String(started.result);
  assert.match(procHandle, /^proc_\d+$/);

  // Delete the workspace directory on disk.
  await rm(workDir, { recursive: true, force: true });

  const extra = { authInfo: { clientId: "caller-1" }, signal: new AbortController().signal };

  await assert.rejects(
    async () => await handlers.get("query")!({ workspace_id: workspaceId, code: "return 1;" }, extra),
    /Workspace root is no longer accessible/,
  );
  await assert.rejects(
    async () => await handlers.get("execute")!({ workspace_id: workspaceId, code: "return 1;" }, extra),
    /Workspace root is no longer accessible/,
  );

  const waited = await handlers.get("wait")!({ workspace_id: workspaceId, ids: [procHandle], yield_time_ms: 0 }, extra);
  assert.equal(waited.structuredContent?.done, false);

  const cancelled = await handlers.get("cancel")!({ workspace_id: workspaceId, ids: [procHandle] }, extra);
  const cancelledJobs = unsafeNarrow<Array<{ id: string; running: boolean }>>(cancelled.structuredContent?.jobs);
  assert.equal(cancelledJobs[0]?.id, procHandle);
  assert.equal(cancelledJobs[0]?.running, false);

  // Symlink-swapped workspace root must still reject cancel.
  await symlink(swappedTarget, workDir, "dir");
  await assert.rejects(
    async () => await handlers.get("cancel")!({ workspace_id: workspaceId, ids: [procHandle] }, extra),
    /Workspace root changed after it was opened/,
  );
});

test("execute exposes searchTools('all') and CQRS descriptions pin canonical parameter names", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-cqrs-integration-"));
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes);
  const queries = new QueryRunner();
  const jobs = new JobCoordinator({ executions, processes });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  const config = subagentsTestConfig(workDir);
  const workspace = testWorkspace(workDir);

  const workspaces = unsafeNarrow<WorkspaceRegistry>({
    getWorkspace: async () => workspace,
    resolvePath: async (_ws: Workspace, rel: string) => join(workDir, rel),
    resolveWorkingDirectory: async () => workDir,
  });

  const registry = new CodeModeRegistry();
  registerReadPlaneTools({ target: registry.registrationTarget, workspaces, jobs });
  registerClaudeTools({
    server: unsafeNarrow<Parameters<typeof registerClaudeTools>[0]["server"]>(registry.registrationTarget),
    config,
    workspaces,
    processSessions: processes,
    inCodeMode: true,
  });

  const descriptions = new Map<string, string>();

  const target: McpRegistrationTarget = {
    registerTool: unsafeNarrow<McpRegistrationTarget["registerTool"]>((name: string, definition: JsonObject) => {
      if (isJsonString(definition.description)) descriptions.set(name, definition.description);

      return undefined;
    }),
    registerResource: unsafeNarrow<McpRegistrationTarget["registerResource"]>(() => undefined),
  };

  registerCqrsTools({ target, config, workspaces, registry, executions, queries, jobs });

  const queryDesc = descriptions.get("query") ?? "";
  const executeDesc = descriptions.get("execute") ?? "";

  assert.match(queryDesc, /search\(\{[^}]*pattern/);
  assert.match(queryDesc, /git_read\(\{[^}]*op/);
  assert.match(executeDesc, /edit\(\{[^}]*edits:\[\{old_text,new_text\}\]/);
  assert.match(executeDesc, /bash\(\{[^}]*command/);

  const run = await executions.start(
    registry,
    workspace.id,
    'const hits = await searchTools("edit"); return hits.map((h) => ({ name: h.name, signature: h.signature }));',
    10_000,
  );

  assert.equal(run.status, "completed", run.error);
  const hits = unsafeNarrow<Array<{ name: string; signature: string }>>(run.result);
  assert.ok(hits.some((h) => h.name === "edit" && h.signature.includes("old_text") && h.signature.includes("new_text")));
});
