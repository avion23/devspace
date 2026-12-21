import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as z from "zod/v4";
import { formatProcessHandle } from "../core/handles.js";
import { fsmReplay } from "../fsm.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { textBlock } from "../tool-surfaces/shared.js";
import {
  CODE_MODE_MANAGER_TRANSITIONS,
  CodeModeExecutions,
  EXECUTION_TRANSITIONS,
} from "./code-mode-executions.js";
import { CodeModeRegistry } from "./code-registry.js";

interface BlockingRegistry {
  registry: CodeModeRegistry;
  /** Resolves once a script has called the blocking tool. */
  entered: Promise<void>;
  release: () => void;
}

/** A registry whose only tool blocks until `release` is called, so a script can be held mid-run. */
function blockingRegistry(): BlockingRegistry {
  const registry = new CodeModeRegistry();
  let release = (): void => undefined;
  let markEntered = (): void => undefined;

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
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
      markEntered();
      await held;

      return { content: [textBlock("released")], structuredContent: { result: "released" } };
    },
  );

  return { registry, entered, release };
}

function executionsFixture(t: test.TestContext): CodeModeExecutions {
  const processes = new ProcessSessionManager();
  const executions = new CodeModeExecutions(processes, { defaultExecYieldMs: 30_000, maxYieldMs: 30_000 });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
  });

  return executions;
}

test("an aborted request ends the execute hold at once and leaves the script running for wait", async (t) => {
  const executions = executionsFixture(t);
  const { registry, entered, release } = blockingRegistry();
  const request = new AbortController();
  const startedAt = performance.now();

  const starting = executions.start(registry, "ws", "return (await tools.hold({})).result;", undefined, "caller", request.signal);

  await entered;
  request.abort();

  const yielded = await starting;

  assert.ok(performance.now() - startedAt < 10_000, "the 30 s hold ended when the request aborted");
  assert.equal(yielded.running, true);
  assert.deepEqual(
    executions.introspectExecution("ws", yielded.execution_id, "caller"),
    { state: "running", transitions: 0, lastEvent: undefined },
  );

  release();

  const finished = await executions.waitUntil("ws", yielded.execution_id, 20_000, "caller");

  assert.equal(finished.status, "completed");
  assert.equal(finished.result, "released");
  assert.deepEqual(
    executions.introspectExecution("ws", yielded.execution_id, "caller"),
    fsmReplay(EXECUTION_TRANSITIONS, "running", ["complete"]).at(-1),
  );
});

test("a request that is already aborted starts no script", async (t) => {
  const executions = executionsFixture(t);
  const { registry } = blockingRegistry();
  const request = new AbortController();

  request.abort();

  await assert.rejects(
    executions.start(registry, "ws", "return 1;", undefined, "caller", request.signal),
    /aborted before the script started/,
  );
  assert.deepEqual(executions.list("ws", "caller"), []);
});

test("execution and manager lifecycles are introspectable and count every transition", async (t) => {
  const executions = executionsFixture(t);
  const { registry, entered } = blockingRegistry();

  assert.deepEqual(executions.introspect(), { state: "open", transitions: 0, lastEvent: undefined });

  const started = await executions.start(registry, "ws", "await tools.hold({});", 0, "caller");

  await entered;

  const cancelled = await executions.cancel("ws", started.execution_id, "caller");

  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(
    executions.introspectExecution("ws", started.execution_id, "caller"),
    fsmReplay(EXECUTION_TRANSITIONS, "running", ["cancel", "cancelled"]).at(-1),
  );
  assert.throws(() => executions.introspectExecution("ws", started.execution_id, "someone-else"), /does not exist/);

  // A second cancel is ignored explicitly: no transition is counted.
  await executions.cancel("ws", started.execution_id, "caller");
  assert.equal(executions.introspectExecution("ws", started.execution_id, "caller").transitions, 2);

  await executions.shutdown();
  await executions.shutdown();
  assert.deepEqual(executions.introspect(), fsmReplay(CODE_MODE_MANAGER_TRANSITIONS, "open", ["close"]).at(-1));
  await assert.rejects(executions.start(registry, "ws", "return 1;"), /shutting down/);
});

test("execution snapshots expose active_process_ids and elapsed_ms, and ownedProcessSessionIds enforces ownership", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-exec-proc-test-"));
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes, { defaultExecYieldMs: 30_000, maxYieldMs: 30_000 });
  const registry = new CodeModeRegistry();

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  registry.registrationTarget.registerTool(
    "run_cmd",
    {
      description: "Runs a shell command via ProcessSessionManager.",
      inputSchema: { workspace_id: z.string(), command: z.string() },
      outputSchema: { result: z.string(), session_id: z.number().optional() },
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
        structuredContent: { result: snapshot.output, session_id: snapshot.sessionId },
      };
    },
  );

  const started = await executions.start(
    registry,
    "ws",
    "return (await tools.run_cmd({ command: 'echo ready; sleep 10' })).result;",
    0,
    "caller-a",
  );

  const deadline = performance.now() + 5_000;
  let activeSnapshot = executions.getSnapshot("ws", started.execution_id, "caller-a");

  while (performance.now() < deadline && !activeSnapshot.active_process_ids?.length) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    activeSnapshot = executions.getSnapshot("ws", started.execution_id, "caller-a");
  }

  assert.equal(activeSnapshot.running, true);
  assert.ok(activeSnapshot.elapsed_ms !== undefined && activeSnapshot.elapsed_ms >= 0);
  assert.ok(activeSnapshot.active_process_ids && activeSnapshot.active_process_ids.length === 1);

  const owned = executions.ownedProcessSessionIds("ws", started.execution_id, "caller-a");

  assert.equal(owned.active.length, 1);
  assert.equal(activeSnapshot.active_process_ids[0], formatProcessHandle(owned.active[0]!));
  assert.deepEqual(owned.recent, owned.active);

  // Strict workspace and caller ownership checks.
  assert.throws(() => executions.ownedProcessSessionIds("ws", started.execution_id, "caller-b"), /does not exist/);
  assert.throws(() => executions.ownedProcessSessionIds("other-ws", started.execution_id, "caller-a"), /does not exist/);

  await executions.cancel("ws", started.execution_id, "caller-a");
});

test("ProcessOwner tracks at most 16 unique recent session IDs", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-recent-proc-test-"));
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const executions = new CodeModeExecutions(processes, { defaultExecYieldMs: 30_000, maxYieldMs: 30_000 });
  const registry = new CodeModeRegistry();

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  registry.registrationTarget.registerTool(
    "echo_once",
    {
      description: "Runs a fast command.",
      inputSchema: { workspace_id: z.string(), index: z.number() },
      outputSchema: { result: z.string() },
      annotations: { readOnlyHint: false },
    },
    async ({ workspace_id, index }) => {
      const snapshot = await processes.start({
        workspaceId: workspace_id,
        command: `echo item-${index}`,
        cwd: workDir,
      });

      return {
        content: [textBlock(snapshot.output)],
        structuredContent: { result: snapshot.output },
      };
    },
  );

  const finished = await executions.start(
    registry,
    "ws",
    "for (let i = 0; i < 18; i++) { await tools.echo_once({ index: i }); } return 'done';",
    20_000,
    "caller-a",
  );

  assert.equal(finished.status, "completed");
  const owned = executions.ownedProcessSessionIds("ws", finished.execution_id, "caller-a");

  assert.deepEqual(owned.active, []);
  assert.equal(owned.recent.length, 16);
  assert.equal(new Set(owned.recent).size, 16);
  assert.ok(owned.recent[0]! < owned.recent[15]!);
});
