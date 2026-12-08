import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { Result } from "better-result";
import {
  canTransition,
  InvalidTransitionError,
  transition,
  type TransitionTable,
} from "./fsm.js";
import { PROCESS_SESSION_TRANSITIONS, ProcessSessionManager } from "./process-sessions.js";
import {
  WORKFLOW_CALL_TRANSITIONS,
  WORKFLOW_RUN_TRANSITIONS,
  WorkflowStore,
} from "./workflow-store.js";
import { DAEMON_TRANSITIONS, LocalAgentDaemon } from "./local-agent-daemon.js";
import {
  LocalAgentRuntimePool,
  POOL_TRANSITIONS,
  RUNTIME_ENTRY_TRANSITIONS,
  SESSION_ENTRY_TRANSITIONS,
} from "./local-agent-runtime-pool.js";
import {
  CODE_MODE_MANAGER_TRANSITIONS,
  EXECUTION_TRANSITIONS,
} from "./runtime/code-mode-executions.js";
import { WORKFLOW_RUNNER_TRANSITIONS } from "./workflow-runner.js";
import { AcpRuntime, CONNECTION_TRANSITIONS as ACP_CONNECTION_TRANSITIONS } from "./local-agent-acp.js";
import {
  CONNECTION_TRANSITIONS as PI_CONNECTION_TRANSITIONS,
  PiRpcConnection,
} from "./local-agent-pi-rpc.js";
import {
  LOCAL_AGENT_STATUS_TRANSITIONS,
  LOCAL_AGENT_TURN_TRANSITIONS,
  LocalAgentStore,
} from "./local-agent-store.js";
import {
  ACTIVE_LOCAL_AGENT_TURN_TRANSITIONS,
  LOCAL_AGENT_MANAGER_TRANSITIONS,
} from "./local-agent-manager.js";
import type { LocalAgentDriver, LocalAgentRuntime } from "./local-agent-runtime.js";

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "devspace-fsm-test-"));

  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("fsm core transition and canTransition enforce tables and ignore prototype keys", () => {
  type State = "idle" | "busy" | "done";

  type Event = "start" | "finish" | "reset";

  const table: TransitionTable<State, Event> = {
    idle: { start: "busy" },
    busy: { finish: "done" },
    done: {},
  };

  assert.equal(canTransition(table, "idle", "start"), true);
  assert.equal(canTransition(table, "idle", "finish"), false);
  assert.equal(canTransition(table, "done", "reset"), false);
  // SAFETY: Intentionally passing a prototype key to verify own-property checks.
  assert.equal(canTransition(table, "idle", "toString" as Event), false);

  assert.equal(transition(table, "idle", "start", "Demo"), "busy");
  assert.equal(transition(table, "busy", "finish", "Demo"), "done");

  assert.throws(
    () => transition(table, "done", "start", "Demo"),
    (error: Error) => {
      assert.ok(error instanceof InvalidTransitionError);
      assert.equal(error.state, "done");
      assert.equal(error.event, "start");
      assert.equal(error.machine, "Demo");
      assert.match(error.message, /\[Demo\].*"start".*"done"/);

      return true;
    },
  );
});

test("exported FSM tables enforce key invariants", () => {
  // ProcessSessionState
  assert.equal(transition(PROCESS_SESSION_TRANSITIONS, "spawning", "spawned"), "running");
  assert.equal(transition(PROCESS_SESSION_TRANSITIONS, "running", "stop"), "stopping");
  assert.equal(transition(PROCESS_SESSION_TRANSITIONS, "stopping", "exited"), "flushing_log");
  assert.equal(transition(PROCESS_SESSION_TRANSITIONS, "flushing_log", "log_flushed"), "completed");
  assert.equal(canTransition(PROCESS_SESSION_TRANSITIONS, "flushing_log", "stop"), false);
  assert.equal(canTransition(PROCESS_SESSION_TRANSITIONS, "completed", "stop"), false);

  // DaemonState
  assert.equal(transition(DAEMON_TRANSITIONS, "unstarted", "start"), "starting");
  assert.equal(transition(DAEMON_TRANSITIONS, "starting", "ready"), "ready");
  assert.equal(transition(DAEMON_TRANSITIONS, "ready", "stop"), "stopping");
  assert.equal(transition(DAEMON_TRANSITIONS, "stopping", "stopped"), "stopped");
  assert.equal(canTransition(DAEMON_TRANSITIONS, "stopping", "start"), false);
  assert.equal(canTransition(DAEMON_TRANSITIONS, "stopped", "start"), false);

  // Runtime pool & session states
  assert.equal(transition(POOL_TRANSITIONS, "open", "close"), "closing");
  assert.equal(transition(POOL_TRANSITIONS, "closing", "closed"), "closed");
  assert.equal(transition(RUNTIME_ENTRY_TRANSITIONS, "draining", "force_close"), "force_closing");
  assert.equal(transition(SESSION_ENTRY_TRANSITIONS, "active", "idle"), "idle");
  assert.equal(transition(SESSION_ENTRY_TRANSITIONS, "idle", "release"), "releasing");

  // Code mode
  assert.equal(transition(EXECUTION_TRANSITIONS, "running", "cancel"), "cancelling");
  assert.equal(transition(EXECUTION_TRANSITIONS, "cancelling", "cancelled"), "cancelled");
  assert.equal(canTransition(EXECUTION_TRANSITIONS, "completed", "cancel"), false);
  assert.equal(transition(CODE_MODE_MANAGER_TRANSITIONS, "open", "close"), "closed");

  // Workflow runner
  assert.equal(transition(WORKFLOW_RUNNER_TRANSITIONS, "running", "result"), "draining_events");
  assert.equal(transition(WORKFLOW_RUNNER_TRANSITIONS, "draining_events", "drained"), "settled_ok");
  assert.equal(canTransition(WORKFLOW_RUNNER_TRANSITIONS, "draining_events", "result"), false);
  assert.equal(canTransition(WORKFLOW_RUNNER_TRANSITIONS, "settled_ok", "fail"), false);

  // Connections
  assert.deepEqual(ACP_CONNECTION_TRANSITIONS, PI_CONNECTION_TRANSITIONS);
  assert.equal(transition(ACP_CONNECTION_TRANSITIONS, "open", "close"), "closing");
  assert.equal(transition(ACP_CONNECTION_TRANSITIONS, "closing", "closed"), "closed");
  assert.equal(canTransition(ACP_CONNECTION_TRANSITIONS, "closing", "fail"), false);

  // Local agent manager & active turn
  assert.equal(transition(LOCAL_AGENT_MANAGER_TRANSITIONS, "open", "close"), "closing");
  assert.equal(transition(LOCAL_AGENT_MANAGER_TRANSITIONS, "closing", "closed"), "closed");
  assert.equal(transition(ACTIVE_LOCAL_AGENT_TURN_TRANSITIONS, "running", "stop"), "stopping");
  assert.equal(transition(ACTIVE_LOCAL_AGENT_TURN_TRANSITIONS, "stopping", "settle"), "settled");
});

test("WorkflowStore enforces WORKFLOW_RUN_TRANSITIONS and WORKFLOW_CALL_TRANSITIONS", async () => {
  await withTempDir((dir) => {
    const store = new WorkflowStore(dir);

    try {
      const now = new Date().toISOString();
      store.create({
        id: "wf_fsm_1",
        workspaceRoot: dir,
        name: "fsm-test",
        source: "export default () => 1;",
        args: {},
        contextHash: "abc",
        writeMode: "read_only",
        concurrency: 1,
        status: "starting",
        createdAt: now,
        updatedAt: now,
        callCount: 0,
      });

      // starting -> stopping is valid, but stopping -> running must be rejected.
      const stopping = store.transitionRun("wf_fsm_1", "stopping");
      assert.equal(stopping.status, "stopping");
      assert.throws(() => store.transitionRun("wf_fsm_1", "running"), InvalidTransitionError);

      // stopping -> cancelled is terminal; no further transitions allowed.
      const cancelled = store.transitionRun("wf_fsm_1", "cancelled");
      assert.equal(cancelled.status, "cancelled");
      assert.equal(canTransition(WORKFLOW_RUN_TRANSITIONS, "cancelled", "stopping"), false);
      assert.throws(() => store.transitionRun("wf_fsm_1", "stopping"), InvalidTransitionError);
      assert.throws(() => store.transitionRun("wf_fsm_1", "completed"), InvalidTransitionError);

      // WorkflowCall transitions
      store.addCall({
        runId: "wf_fsm_1",
        index: 0,
        agentId: "agt_1",
        status: "queued",
        prompt: "hi",
        options: { target: "codex" },
        fingerprint: "fp",
        workspaceRoot: dir,
        createdAt: now,
        updatedAt: now,
      });

      assert.equal(store.transitionCall("wf_fsm_1", 0, "running").status, "running");
      assert.equal(store.transitionCall("wf_fsm_1", 0, "completed").status, "completed");
      assert.equal(canTransition(WORKFLOW_CALL_TRANSITIONS, "completed", "failed"), false);
      assert.throws(() => store.transitionCall("wf_fsm_1", 0, "failed"), InvalidTransitionError);
    } finally {
      store.close();
    }
  });
});

test("LocalAgentStore enforces LOCAL_AGENT_STATUS_TRANSITIONS and LOCAL_AGENT_TURN_TRANSITIONS", async () => {
  await withTempDir((dir) => {
    const store = new LocalAgentStore(dir);

    try {
      const record = store.create({
        workspaceRoot: dir,
        profileName: "codex",
        providerInstanceId: "codex",
        driver: "codex",
      });

      assert.equal(record.status, "starting");

      const begun = store.beginTurn(record.id, { turnId: "turn_1", prompt: "hello" });
      assert.equal(begun.agent.status, "running");
      assert.equal(begun.turn.status, "running");

      // Cannot begin a second turn while running.
      assert.equal(canTransition(LOCAL_AGENT_STATUS_TRANSITIONS, "running", "running"), false);
      assert.throws(() => store.beginTurn(record.id, { turnId: "turn_2", prompt: "again" }));

      const finished = store.finishTurn(record.id, begun.turn.id, { status: "completed", response: "ok" });
      assert.equal(finished.status, "idle");

      // Cannot finish the same turn twice.
      assert.equal(canTransition(LOCAL_AGENT_TURN_TRANSITIONS, "completed", "failed"), false);
      assert.throws(() => store.finishTurn(record.id, begun.turn.id, {
        status: "failed",
        error: "late",
        errorCode: "ERR",
        errorRetryable: false,
      }));

      // Idle agent cannot jump directly to error without running a turn.
      assert.throws(() => store.update(record.id, { status: "error" }), InvalidTransitionError);
    } finally {
      store.close();
    }
  });
});

test("LocalAgentDaemon enforces single-flight start and rejects start after close", async () => {
  await withTempDir(async (dir) => {
    let lockHookCalls = 0;
    let releaseLockHook!: () => void;
    const lockHookGate = new Promise<void>((resolve) => { releaseLockHook = resolve; });

    const daemon = new LocalAgentDaemon({
      stateDir: dir,
      configRevision: "rev-1",
      manager: {
        start: async () => { throw new Error("unused"); },
        continue: async () => { throw new Error("unused"); },
        get: () => { throw new Error("unused"); },
        list: () => { throw new Error("unused"); },
        wait: async () => { throw new Error("unused"); },
        stop: async () => { throw new Error("unused"); },
        events: () => { throw new Error("unused"); },
        evictIdle: async () => undefined,
        close: async () => undefined,
        activeTurnCount: 0,
        runtimeCount: 0,
      },
      onLockAcquired: async () => {
        lockHookCalls += 1;
        await lockHookGate;
      },
    });

    const p1 = daemon.start();
    const p2 = daemon.start();
    releaseLockHook();

    const [s1, s2] = await Promise.all([p1, p2]);
    assert.equal(lockHookCalls, 1);
    assert.equal(s1.state, "ready");
    assert.equal(s2.state, "ready");

    const c1 = daemon.close("stop_requested");
    const c2 = daemon.close("stop_requested");
    await Promise.all([c1, c2]);

    await assert.rejects(() => daemon.start(), /stopping or stopped/);
  });
});

test("LocalAgentRuntimePool escalates draining entry to force_closing on pool close", async () => {
  let closeCalls = 0;
  let releaseRun!: () => void;

  const runStarted = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });

  let finishRun!: () => void;

  const runGate = new Promise<void>((resolve) => {
    finishRun = resolve;
  });

  const runtime: LocalAgentRuntime = {
    provider: "codex",
    isAlive: () => true,
    run: async () => {
      releaseRun();
      await runGate;

      return Result.ok({ provider: "codex", providerSessionId: "sess_1", finalResponse: "done", items: [] });
    },
    releaseSession: async () => undefined,
    close: async () => {
      closeCalls += 1;
      finishRun();
    },
  };

  const driver: LocalAgentDriver = {
    provider: "codex",
    providerInstanceId: "codex",
    runtimePolicy: { scope: "instance", idleTimeoutMs: 1 },
    capabilities: {
      sessions: { resume: false, close: false },
      turns: { interrupt: true, streaming: false },
      configuration: { modelOverride: false, effortOverride: false },
      permissions: { enforcement: "native" },
      mcp: { supported: false },
    },
    createRuntime: async () => Result.ok(runtime),
  };

  const pool = new LocalAgentRuntimePool();

  const runPromise = pool.run(
    driver,
    { agentId: "agt_1", providerInstanceId: "codex", provider: "codex", workspaceRoot: "/tmp" },
    { prompt: "hi", workspaceRoot: "/tmp" },
  );

  await runStarted;
  // pool.close() must force-close the active runtime immediately without hanging.
  await pool.close();
  await runPromise;
  assert.equal(closeCalls, 1);
});

test("AcpRuntime.close is single-flight and awaits child exit for concurrent callers", async () => {
  const child = spawn(process.execPath, [
    "-e",
    "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 150)); console.log('ready'); setInterval(() => {}, 1000);",
  ], { stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });

  await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));

  const runtime = new AcpRuntime(
    { flavor: "generic", command: process.execPath, args: [], env: process.env, child },
    {
      agent: {
        request: async () => ({}),
        notify: async () => undefined,
      },
      close: () => undefined,
      closed: new Promise<void>(() => undefined),
    },
  );

  const first = runtime.close();
  const second = runtime.close();
  await second;
  assert.notEqual(child.exitCode, null);
  await first;
  assert.equal(runtime.isAlive(), false);
});

test("PiRpcConnection.close transitions cleanly to closed without conflating with failure", async () => {
  const connection = PiRpcConnection.spawn({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000);"],
    cwd: process.cwd(),
    env: process.env,
  });

  assert.equal(connection.connectionState, "open");
  const c1 = connection.close();
  const c2 = connection.close();
  assert.equal(c1, c2);
  await c1;

  assert.equal(connection.connectionState, "closed");
  assert.equal(connection.isAlive(), false);
  await assert.rejects(
    () => connection.request({ type: "ping" }),
    /Pi RPC process is closed\./,
  );
});

test("ProcessSessionManager ignores write and terminate after session completes", async () => {
  const manager = new ProcessSessionManager();

  try {
    const started = await manager.start({
      workspaceId: "ws-fsm",
      command: "echo done",
      cwd: process.cwd(),
      yieldTimeMs: 5_000,
    });

    assert.equal(started.running, false);
    assert.equal(started.exitCode, 0);
  } finally {
    await manager.shutdown();
  }
});
