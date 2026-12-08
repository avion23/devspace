import assert from "node:assert/strict";
import test from "node:test";
import { Result } from "better-result";
import type { ServerConfig } from "../config.js";
import { validateCustomAgentRequestId } from "../core/handles.js";
import type { LocalAgentProviderStatus } from "../local-agent-catalog.js";
import { AgentScopeError, AgentTargetError } from "../local-agent-errors.js";
import type {
  LocalAgentTurnEvents,
  LocalAgentTurnEventsQuery,
  LocalAgentWaitResult,
  RunOverrides,
  StartLocalAgentInput,
} from "../local-agent-manager.js";
import type { LocalAgentRecord, LocalAgentWorkspaceScope } from "../local-agent-store.js";
import { WorkflowError, type WorkflowRun, type WorkflowRunInput } from "../workflow-types.js";
import type { Workspace } from "../workspaces.js";
import {
  AgentBridge,
  AgentBridgeError,
  normalizeAgentRecord,
  normalizeWorkflowRun,
  toAgentConfig,
  unwrapAgentResult,
  type AgentClientLike,
} from "./agent-bridge.js";

function createTestConfig(subagentsEnabled: boolean): ServerConfig {
  return {
    configDir: "/tmp/devspace-test/config",
    allowedRoots: ["/tmp/devspace-test/workspaces"],
    stateDir: "/tmp/devspace-test/state",
    worktreeRoot: "/tmp/devspace-test/worktrees",
    devspaceAgentsDir: "/tmp/devspace-test/agents",
    subagents: {
      enabled: subagentsEnabled,
      instructions: "on-demand",
      providers: [
        {
          id: "codex",
          driver: "codex",
          enabled: true,
          model: "gpt-5.6-luna",
          effort: "high",
        },
        {
          id: "claude",
          driver: "claude",
          enabled: true,
        },
      ],
    },
    agentDir: "/tmp/devspace-test/agent-dir",
    host: "127.0.0.1",
    port: 3000,
    oauth: {
      ownerToken: "test-owner-token-123456",
      publicBaseUrl: "http://127.0.0.1:3000",
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86_400,
      refreshTokenAbsoluteTtlSeconds: 604_800,
      refreshTokenGraceSeconds: 60,
      maxRegisteredClients: 16,
      scopes: ["mcp"],
      allowedResourceUrls: [],
      allowedRedirectHosts: [],
    },
    allowedHosts: ["127.0.0.1", "localhost"],
    publicBaseUrl: "http://127.0.0.1:3000",
    toolSurfaceOverride: undefined,
    experimentalCodeMode: false,
    processes: {
      defaultExecYieldMs: 1000,
      defaultPollYieldMs: 1000,
      maxYieldMs: 55_000,
      defaultCommandTimeoutSeconds: 900,
      maxCommandTimeoutSeconds: 3_600,
      maxScriptMs: 3_600_000,
      completedSessionTtlMs: 3_600_000,
    },
    uiEnabled: false,
    activity: { enabled: false, maxTurns: 20 },
    artifactsEnabled: true,
    artifactMaxFileBytes: 1_048_576,
    skillsEnabled: true,
    skillPaths: [],
    devspaceSkillsDir: "/tmp/devspace-test/skills",
    logging: {
      level: "info",
      format: "json",
      requests: false,
      assets: false,
      toolCalls: false,
      shellCommands: false,
      trustProxy: false,
    },
  };
}

function createTestWorkspace(): Workspace {
  return {
    id: "ws_test_123",
    root: "/tmp/devspace-test/workspaces/app",
    canonicalRoot: "/tmp/devspace-test/workspaces/app",
    mode: "checkout",
    skills: [],
    skillDiagnostics: [],
    agentProfiles: [
      {
        name: "reviewer",
        description: "Code reviewer",
        provider: "codex",
        model: "gpt-5.6-luna",
        effort: "max",
        filePath: "/tmp/devspace-test/workspaces/app/.devspace/agents/reviewer.md",
        body: "Review carefully.",
        disabled: false,
      },
      {
        name: "disabled-profile",
        description: "Disabled profile",
        provider: "codex",
        filePath: "/tmp/devspace-test/workspaces/app/.devspace/agents/disabled.md",
        body: "Unused.",
        disabled: true,
      },
    ],
  };
}

function createAgentRecord(overrides: Partial<LocalAgentRecord> = {}): LocalAgentRecord {
  return {
    id: "agt_001",
    workspaceId: "ws_test_123",
    workspaceRoot: "/tmp/devspace-test/workspaces/app",
    profileName: "reviewer",
    providerInstanceId: "codex",
    driver: "codex",
    model: "gpt-5.6-luna",
    effort: "max",
    writeMode: "read_only",
    status: "running",
    latestTurnId: "turn_001",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

function createWorkflowRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: "wfl_001",
    name: "review-flow",
    workspaceId: "ws_test_123",
    workspaceRoot: "/tmp/devspace-test/workspaces/app",
    status: "running",
    writeMode: "read_only",
    concurrency: 2,
    callCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

interface RecordedCalls {
  start: StartLocalAgentInput[];
  continue: Array<{ agentId: string; prompt: string; overrides: RunOverrides; scope: LocalAgentWorkspaceScope }>;
  get: Array<{ agentId: string; scope: LocalAgentWorkspaceScope }>;
  list: LocalAgentWorkspaceScope[];
  wait: Array<{ agentIds: readonly string[]; scope: LocalAgentWorkspaceScope; timeoutMs?: number }>;
  stopAgent: Array<{ agentId: string; scope: LocalAgentWorkspaceScope }>;
  events: Array<{ agentId: string; scope: LocalAgentWorkspaceScope; query?: LocalAgentTurnEventsQuery }>;
  runWorkflow: WorkflowRunInput[];
  getWorkflow: Array<{ id: string; scope: LocalAgentWorkspaceScope }>;
  listWorkflows: LocalAgentWorkspaceScope[];
  waitWorkflow: Array<{ id: string; scope: LocalAgentWorkspaceScope; timeoutMs?: number }>;
  cancelWorkflow: Array<{ id: string; scope: LocalAgentWorkspaceScope }>;
}

interface FakeAgentClient {
  client: AgentClientLike;
  calls: RecordedCalls;
}

function createFakeClient(
  overrides: Partial<AgentClientLike> = {},
): FakeAgentClient {
  const calls: RecordedCalls = {
    start: [],
    continue: [],
    get: [],
    list: [],
    wait: [],
    stopAgent: [],
    events: [],
    runWorkflow: [],
    getWorkflow: [],
    listWorkflows: [],
    waitWorkflow: [],
    cancelWorkflow: [],
  };

  const defaultRecord = createAgentRecord();
  const defaultWorkflow = createWorkflowRun();

  const client: AgentClientLike = {
    async start(input) {
      calls.start.push(input);

      return Result.ok(createAgentRecord({ id: input.agentId ?? "agt_001" }));
    },
    async continue(agentId, prompt, runOverrides = {}, scope) {
      calls.continue.push({ agentId, prompt, overrides: runOverrides, scope });

      return Result.ok(createAgentRecord({ id: agentId }));
    },
    async get(agentId, scope) {
      calls.get.push({ agentId, scope });

      return Result.ok(createAgentRecord({ id: agentId }));
    },
    async list(scope) {
      calls.list.push(scope);

      return Result.ok([defaultRecord]);
    },
    async wait(agentIds, scope, timeoutMs) {
      calls.wait.push({ agentIds, scope, timeoutMs });

      const waitResults: LocalAgentWaitResult[] = agentIds.map((id) => ({
        id,
        status: "completed",
        response: "done",
      }));

      return Result.ok(waitResults);
    },
    async stopAgent(agentId, scope) {
      calls.stopAgent.push({ agentId, scope });

      return Result.ok(createAgentRecord({ id: agentId, status: "stopped" }));
    },
    async events(agentId, scope, query) {
      calls.events.push({ agentId, scope, query });

      const turnEvents: LocalAgentTurnEvents = {
        agentId,
        turnId: query?.turnId ?? "turn_001",
        status: "completed",
        events: [],
      };

      return Result.ok(turnEvents);
    },
    async runWorkflow(input) {
      calls.runWorkflow.push(input);

      return Result.ok(defaultWorkflow);
    },
    async getWorkflow(id, scope) {
      calls.getWorkflow.push({ id, scope });

      return Result.ok(createWorkflowRun({ id }));
    },
    async listWorkflows(scope) {
      calls.listWorkflows.push(scope);

      return Result.ok([defaultWorkflow]);
    },
    async waitWorkflow(id, scope, timeoutMs) {
      calls.waitWorkflow.push({ id, scope, timeoutMs });

      return Result.ok(createWorkflowRun({ id, status: "completed" }));
    },
    async cancelWorkflow(id, scope) {
      calls.cancelWorkflow.push({ id, scope });

      return Result.ok(createWorkflowRun({ id, status: "cancelled" }));
    },
    ...overrides,
  };

  return { client, calls };
}

test("AgentBridge does not call clientFactory on construction or targets()", () => {
  let factoryCalls = 0;

  const providerStatuses: LocalAgentProviderStatus[] = [
    {
      id: "codex",
      driver: "codex",
      enabled: true,
      available: true,
      usable: true,
      model: "gpt-5.6-luna",
      effort: "high",
      note: "Codex ready",
    },
    {
      id: "claude",
      driver: "claude",
      enabled: true,
      available: false,
      usable: false,
      reason: "claude executable not found",
    },
  ];

  const bridge = new AgentBridge({
    config: createTestConfig(true),
    clientFactory: () => {
      factoryCalls += 1;

      return createFakeClient().client;
    },
    resolveProviders: () => providerStatuses,
  });

  assert.equal(factoryCalls, 0);
  assert.equal(bridge.isEnabled(), true);

  const snapshot = bridge.targets(createTestWorkspace());

  assert.equal(factoryCalls, 0);
  assert.equal(snapshot.enabled, true);
  assert.deepEqual(snapshot.targets, [
    {
      name: "reviewer",
      kind: "profile",
      provider: "codex",
      model: "gpt-5.6-luna",
      effort: "max",
      description: "Code reviewer",
    },
    {
      name: "codex",
      kind: "provider",
      provider: "codex",
      model: "gpt-5.6-luna",
      effort: "high",
      note: "Codex ready",
    },
  ]);
  assert.deepEqual(snapshot.unavailable, [
    {
      id: "claude",
      reason: "claude executable not found",
    },
  ]);
});

test("AgentBridge rejects daemon-backed operations when subagents are disabled without calling clientFactory", async () => {
  let factoryCalls = 0;
  const workspace = createTestWorkspace();

  const bridge = new AgentBridge({
    config: createTestConfig(false),
    clientFactory: () => {
      factoryCalls += 1;

      return createFakeClient().client;
    },
    resolveProviders: () => [
      {
        id: "codex",
        driver: "codex",
        enabled: true,
        available: true,
        usable: false,
      },
    ],
  });

  assert.equal(bridge.isEnabled(), false);

  const snapshot = bridge.targets(workspace);

  assert.equal(snapshot.enabled, false);
  assert.deepEqual(snapshot.targets, []);
  assert.deepEqual(snapshot.unavailable, [{ id: "codex", reason: "subagents disabled" }]);

  const disabledMessage = /Subagents are disabled in DevSpace configuration\./;

  await assert.rejects(() => bridge.run(workspace, { target: "codex", prompt: "hi" }), disabledMessage);
  await assert.rejects(() => bridge.continue(workspace, { agentId: "agt_001", prompt: "next" }), disabledMessage);
  await assert.rejects(() => bridge.list(workspace), disabledMessage);
  await assert.rejects(() => bridge.show(workspace, "agt_001"), disabledMessage);
  await assert.rejects(() => bridge.events(workspace, "agt_001"), disabledMessage);
  await assert.rejects(() => bridge.waitAgents(workspace, ["agt_001"], 1000), disabledMessage);
  await assert.rejects(() => bridge.stop(workspace, "agt_001"), disabledMessage);
  await assert.rejects(() => bridge.runWorkflow(workspace, { name: "review" }), disabledMessage);
  await assert.rejects(() => bridge.getWorkflow(workspace, "wfl_001"), disabledMessage);
  await assert.rejects(() => bridge.listWorkflows(workspace), disabledMessage);
  await assert.rejects(() => bridge.waitWorkflow(workspace, "wfl_001", 1000), disabledMessage);
  await assert.rejects(() => bridge.cancelWorkflow(workspace, "wfl_001"), disabledMessage);

  assert.equal(factoryCalls, 0);
});

test("AgentBridge lazily constructs one client, reuses it across calls, and forwards workspace scope", async () => {
  let factoryCalls = 0;
  const { client, calls } = createFakeClient();
  const workspace = createTestWorkspace();

  const bridge = new AgentBridge({
    config: createTestConfig(true),
    clientFactory: () => {
      factoryCalls += 1;

      return client;
    },
  });

  assert.equal(factoryCalls, 0);

  const started = await bridge.run(workspace, {
    target: "reviewer",
    prompt: "inspect diff",
    model: "gpt-5.6-luna",
    effort: "max",
    writeMode: "allowed",
    requestId: "req_custom_1",
    worktree: true,
  });

  assert.equal(factoryCalls, 1);
  assert.equal(started.id, "req_custom_1");
  assert.deepEqual(calls.start[0], {
    agentId: "req_custom_1",
    target: "reviewer",
    prompt: "inspect diff",
    workspaceRoot: workspace.root,
    workspaceId: workspace.id,
    model: "gpt-5.6-luna",
    effort: "max",
    writeMode: "allowed",
    worktree: {},
  });

  await bridge.run(workspace, {
    target: "codex",
    prompt: "branch worktree",
    worktree: { branch: "feat/branch" },
  });

  assert.deepEqual(calls.start[1], {
    target: "codex",
    prompt: "branch worktree",
    workspaceRoot: workspace.root,
    workspaceId: workspace.id,
    worktree: { branch: "feat/branch" },
  });

  await bridge.continue(workspace, {
    agentId: "agent:agt_001",
    prompt: "follow up",
    writeMode: "read_only",
  });
  await bridge.list(workspace);
  await bridge.show(workspace, "agent:agt_001");
  await bridge.events(workspace, "agt_001", { turnId: "turn_002", afterSeq: 4 });
  await bridge.waitAgents(workspace, ["agent:agt_001", "agt_002"], 5000);
  await bridge.stop(workspace, "agent:agt_001");
  await bridge.runWorkflow(workspace, { name: "review-flow", args: { strict: true }, writeMode: "read_only" });
  await bridge.getWorkflow(workspace, "wfl_001");
  await bridge.listWorkflows(workspace);
  await bridge.waitWorkflow(workspace, "wfl_001", 8000);
  await bridge.cancelWorkflow(workspace, "wfl_001");

  assert.equal(factoryCalls, 1);

  const expectedScope: LocalAgentWorkspaceScope = {
    workspaceRoot: workspace.root,
    workspaceId: workspace.id,
  };

  assert.deepEqual(calls.continue[0], {
    agentId: "agt_001",
    prompt: "follow up",
    overrides: { writeMode: "read_only" },
    scope: expectedScope,
  });
  assert.deepEqual(calls.list[0], expectedScope);
  assert.deepEqual(calls.get[0], { agentId: "agt_001", scope: expectedScope });
  assert.deepEqual(calls.events[0], {
    agentId: "agt_001",
    scope: expectedScope,
    query: { turnId: "turn_002", afterSeq: 4 },
  });
  assert.deepEqual(calls.wait[0], {
    agentIds: ["agt_001", "agt_002"],
    scope: expectedScope,
    timeoutMs: 5000,
  });
  assert.deepEqual(calls.stopAgent[0], { agentId: "agt_001", scope: expectedScope });
  assert.deepEqual(calls.runWorkflow[0], {
    workspaceRoot: workspace.root,
    workspaceId: workspace.id,
    name: "review-flow",
    args: { strict: true },
    writeMode: "read_only",
  });
  assert.deepEqual(calls.getWorkflow[0], { id: "wfl_001", scope: expectedScope });
  assert.deepEqual(calls.listWorkflows[0], expectedScope);
  assert.deepEqual(calls.waitWorkflow[0], { id: "wfl_001", scope: expectedScope, timeoutMs: 8000 });
  assert.deepEqual(calls.cancelWorkflow[0], { id: "wfl_001", scope: expectedScope });
});

test("AgentBridge rejects reserved requestId prefixes and invalid agent ids", async () => {
  const { client, calls } = createFakeClient();
  const workspace = createTestWorkspace();

  const bridge = new AgentBridge({
    config: createTestConfig(true),
    clientFactory: () => client,
  });

  for (const reserved of ["exec_foo", "proc_1", "wf_1", "wfl_1", "agent:foo"]) {
    assert.throws(
      () => validateCustomAgentRequestId(reserved),
      /cannot start with reserved prefix/,
    );

    await assert.rejects(
      () => bridge.run(workspace, { target: "codex", prompt: "hi", requestId: reserved }),
      /cannot start with reserved prefix/,
    );
  }

  await assert.rejects(
    () => bridge.run(workspace, { target: "codex", prompt: "hi", requestId: "-invalid" }),
    /Request id must be 1-128 characters/,
  );

  await assert.rejects(
    () => bridge.show(workspace, "agent:"),
    /Subagent id must be 1-128 characters/,
  );

  assert.equal(calls.start.length, 0);
  assert.equal(calls.get.length, 0);
});

test("AgentBridge unwraps client errors preserving message and code", async () => {
  const targetError = new AgentTargetError({
    code: "UNKNOWN_TARGET",
    target: "missing-profile",
    retryable: false,
    message: "Unknown subagent target: missing-profile.",
  });

  const scopeError = new AgentScopeError({
    code: "WORKSPACE_MISMATCH",
    agentId: "agt_001",
    workspaceId: "ws_other",
    operation: "agent.get",
    retryable: false,
    message: "Agent belongs to another workspace.",
  });

  const { client } = createFakeClient({
    async start() {
      return Result.err(targetError);
    },
    async get() {
      return Result.err(scopeError);
    },
    async runWorkflow() {
      return Result.err(new WorkflowError("WORKFLOW_INVALID", "Workflow failed validation.", false));
    },
  });

  const bridge = new AgentBridge({
    config: createTestConfig(true),
    clientFactory: () => client,
  });

  const workspace = createTestWorkspace();

  await assert.rejects(
    () => bridge.run(workspace, { target: "missing-profile", prompt: "test" }),
    (error: Error) => {
      assert.ok(error instanceof AgentBridgeError);
      assert.equal(error.message, "Unknown subagent target: missing-profile.");
      assert.equal(error.code, "UNKNOWN_TARGET");
      assert.equal(error.retryable, false);

      return true;
    },
  );

  await assert.rejects(
    () => bridge.show(workspace, "agt_001"),
    (error: Error) => {
      assert.ok(error instanceof AgentBridgeError);
      assert.equal(error.message, "Agent belongs to another workspace.");
      assert.equal(error.code, "WORKSPACE_MISMATCH");

      return true;
    },
  );

  await assert.rejects(
    () => bridge.runWorkflow(workspace, { name: "bad" }),
    (error: Error) => {
      assert.ok(error instanceof AgentBridgeError);
      assert.equal(error.message, "Workflow failed validation.");
      assert.equal(error.code, "WORKFLOW_INVALID");

      return true;
    },
  );
});

test("AgentBridge.listWorkflows rejects with the daemon's WORKFLOWS_UNAVAILABLE code when workflows are disabled", async () => {
  const { client } = createFakeClient({
    async listWorkflows() {
      return Result.err(new WorkflowError("WORKFLOWS_UNAVAILABLE", "Workflows are experimental and disabled in this daemon."));
    },
  });

  const bridge = new AgentBridge({ config: createTestConfig(true), clientFactory: () => client });

  await assert.rejects(
    () => bridge.listWorkflows(createTestWorkspace()),
    (error: Error) => {
      assert.ok(error instanceof AgentBridgeError);
      assert.equal(error.code, "WORKFLOWS_UNAVAILABLE");
      assert.equal(error.message, "Workflows are experimental and disabled in this daemon.");

      return true;
    },
  );
});

test("waitAgents and waitWorkflow honor AbortSignal", async () => {
  const { client } = createFakeClient({
    async wait() {
      return new Promise<never>(() => {});
    },
    async waitWorkflow() {
      return new Promise<never>(() => {});
    },
  });

  const bridge = new AgentBridge({
    config: createTestConfig(true),
    clientFactory: () => client,
  });

  const workspace = createTestWorkspace();

  const alreadyAborted = new AbortController();
  alreadyAborted.abort(new Error("pre-aborted"));

  await assert.rejects(
    () => bridge.waitAgents(workspace, ["agt_001"], 5000, alreadyAborted.signal),
    /pre-aborted/,
  );

  const midWaitController = new AbortController();
  const waitPromise = bridge.waitWorkflow(workspace, "wfl_001", 5000, midWaitController.signal);

  midWaitController.abort(new Error("cancelled by caller"));

  await assert.rejects(() => waitPromise, /cancelled by caller/);
});

test("pure helper functions extract config, convert workflow failures, unwrap results, and normalize records", () => {
  const serverConfig = createTestConfig(true);
  const agentConfig = toAgentConfig(serverConfig);

  assert.deepEqual(agentConfig, {
    configDir: serverConfig.configDir,
    allowedRoots: serverConfig.allowedRoots,
    stateDir: serverConfig.stateDir,
    worktreeRoot: serverConfig.worktreeRoot,
    devspaceAgentsDir: serverConfig.devspaceAgentsDir,
    subagents: serverConfig.subagents,
    agentDir: serverConfig.agentDir,
  });

  assert.equal(unwrapAgentResult(Result.ok(42)), 42);

  assert.throws(
    () => unwrapAgentResult(Result.err({ message: "boom", code: "TEST_ERR", retryable: true })),
    (error: Error) => {
      assert.ok(error instanceof AgentBridgeError);
      assert.equal(error.message, "boom");
      assert.equal(error.code, "TEST_ERR");
      assert.equal(error.retryable, true);

      return true;
    },
  );

  const normalizedAgent = normalizeAgentRecord(
    createAgentRecord({
      worktreePath: "/tmp/wt/1",
      branch: "feat/wt",
      sandbox: { sandbox: "worktree-embedded", warnings: ["unsandboxed"] },
      previouslyUnsandboxed: true,
      lastUnsandboxedAt: "2026-01-01T00:00:00.500Z",
      latestResponse: "ok",
    }),
  );

  assert.equal(normalizedAgent.profile, "reviewer");
  assert.equal(normalizedAgent.provider, "codex");
  assert.equal(normalizedAgent.sandbox, "worktree-embedded");
  assert.deepEqual(normalizedAgent.warnings, ["unsandboxed"]);
  assert.equal(normalizedAgent.previouslyUnsandboxed, true);
  assert.equal(normalizedAgent.worktreePath, "/tmp/wt/1");
  assert.equal(normalizedAgent.branch, "feat/wt");
  assert.equal(normalizedAgent.latestResponse, "ok");

  const normalizedRun = normalizeWorkflowRun(
    createWorkflowRun({
      status: "completed",
      resumeOf: "wfl_000",
      result: { summary: "all clear" },
    }),
  );

  assert.equal(normalizedRun.id, "wfl_001");
  assert.equal(normalizedRun.status, "completed");
  assert.equal(normalizedRun.resumeOf, "wfl_000");
  assert.deepEqual(normalizedRun.result, { summary: "all clear" });
});
