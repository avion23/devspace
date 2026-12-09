import { isObjectValue, isFunctionValue, isJsonNumber, isJsonString, isJsonObject, optionalFields } from "./json-value.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import type { JsonObject, WireInput } from "./json-value.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_RUNNING_EXECUTIONS } from "./runtime/code-mode-executions.js";
import { loadConfig, type ServerConfig } from "./config.js";
import type { LocalAgentProviderAvailability } from "./local-agent-availability.js";
import { buildLocalAgentProviderStatuses } from "./local-agent-catalog.js";
import type { SubagentsConfig } from "./local-agent-config.js";
import { isLocalAgentDriverKind } from "./local-agent-provider.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import {
  configureHttpServer,
  createMcpServer,
  createServer,
} from "./server.js";
import type { ToolSurfaceName } from "./tool-surfaces/index.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import {
  listActivityWorkspaces,
  listTurnToolCalls,
  listWorkspaceTurns,
  readTurnDiff,
} from "./workspace-activity.js";
import { WorkspaceActivityJournal } from "./workspace-activity-journal.js";
import { WorkspaceActivityStore } from "./workspace-activity-store.js";

const execFileAsync = promisify(execFile);

test("tool surfaces expose the expected host-facing tools", async (t) => {
  const cases: Array<{
    surface: ToolSurfaceName;
    expected: string[];
  }> = [
    {
      surface: "claude",
      expected: ["open_workspace", "read", "write", "edit", "bash", "exec_command", "write_stdin", "show_changes"],
    },
    {
      surface: "codex",
      expected: ["open_workspace", "read", "apply_patch", "exec_command", "write_stdin", "show_changes"],
    },
  ];

  for (const { surface, expected } of cases) {
    await t.test(surface, async (nested) => {
      const context = await fixture(nested, { surface, uiEnabled: false });
      const tools = await context.client.listTools();

      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expected.sort(),
      );
    });
  }
});

test("experimental Code Mode bootstraps CQRS planes, enforces read-only query isolation, and executes through MCP", async (t) => {
  const context = await fixture(t, { experimentalCodeMode: true, uiEnabled: false, git: true });
  const listed = await context.client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
    "cancel", "execute", "open_workspace", "query", "show_changes", "wait",
  ]);

  const queryTool = listed.tools.find((tool) => tool.name === "query");
  const waitTool = listed.tools.find((tool) => tool.name === "wait");
  const executeTool = listed.tools.find((tool) => tool.name === "execute");
  const cancelTool = listed.tools.find((tool) => tool.name === "cancel");
  assert.equal(queryTool?.annotations?.readOnlyHint, true);
  assert.equal(waitTool?.annotations?.readOnlyHint, true);
  assert.equal(executeTool?.annotations?.readOnlyHint, false);
  assert.equal(cancelTool?.annotations?.readOnlyHint, false);

  const opened = await callOpen(context.client, context.project);
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(opened).workspace_id as string;

  // SAFETY: The surrounding checks or construction already match this type.
  const codeMode = structuredContent(opened).code_mode as {
    query_signatures: string;
    execute_only_signatures: string;
  };

  assert.match(codeMode.query_signatures, /read\(/);
  assert.match(codeMode.query_signatures, /list\(/);
  assert.match(codeMode.query_signatures, /search\(/);
  assert.match(codeMode.query_signatures, /git_read\(/);
  assert.doesNotMatch(codeMode.query_signatures, /apply_patch\(/);
  assert.doesNotMatch(codeMode.query_signatures, /exec_command\(/);
  assert.match(codeMode.execute_only_signatures, /apply_patch\(/);
  assert.match(codeMode.execute_only_signatures, /exec_command\(/);
  // The planes are disjoint: a read-only tool is declared once, never repeated under execute.
  assert.doesNotMatch(codeMode.execute_only_signatures, /\bread\(/);
  assert.doesNotMatch(codeMode.execute_only_signatures, /git_read\(/);
  assert.match(JSON.stringify(opened.content), /declare const tools/);
  assert.doesNotMatch(codeMode.query_signatures, /workspace_id/);
  assert.doesNotMatch(codeMode.execute_only_signatures, /workspace_id/);

  await writeFile(join(context.project, "note.txt"), "hello world\n");

  const queried = structuredContent(await context.client.callTool({
    name: "query",
    arguments: {
      workspace_id: workspaceId,
      code: `const [file, listing, found, gitStatus] = await Promise.all([
          tools.read({ path: "note.txt" }),
          tools.list({ max_depth: 2 }),
          tools.search({ pattern: "hello", path: "note.txt" }),
          tools.git_read({ op: "status" }),
        ]);
        return {
          content: file.result.trim(),
          entries: listing.entries,
          matches: found.matches.length,
          status: gitStatus.output.trim(),
        };`,
    },
  }));

  assert.equal(queried.status, "completed");
  // SAFETY: The surrounding checks or construction already match this type.
  const queryValue = queried.value as { content: string; entries: string[]; matches: number; status: string };
  assert.equal(queryValue.content, "hello world");
  assert.ok(queryValue.entries.includes("note.txt"));
  assert.equal(queryValue.matches, 1);
  assert.match(queryValue.status, /\?\? note\.txt/);

  // query plane physically excludes mutating tools.
  const blockedQuery = structuredContent(await context.client.callTool({
    name: "query",
    arguments: {
      workspace_id: workspaceId,
      code: `return await tools.apply_patch({ patch: "*** Begin Patch\\n*** End Patch" });`,
    },
  }));

  assert.equal(blockedQuery.status, "failed");

  const executed = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: `const file = await tools.read({ path: "note.txt" });
        const found = await tools.exec_command({ cmd: "git status --short" });
        return { content: file.result.trim(), status: found.result.trim() };`,
    },
  }));

  assert.equal(executed.status, "completed");
  // SAFETY: The surrounding checks or construction already match this type.
  assert.match((executed.value as { status: string }).status, /^\?\? note\.txt/);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.equal((executed.value as { content: string }).content, "hello world");

  const patched = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: `return await tools.apply_patch({ patch: "*** Begin Patch\\n*** Update File: note.txt\\n@@\\n-hello world\\n+hello code mode\\n*** End Patch" });`,
    },
  }));

  assert.equal(patched.status, "completed");
  assert.equal(await readFile(join(context.project, "note.txt"), "utf8"), "hello code mode\n");

  const reviewed = structuredContent(await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  }));

  // SAFETY: The surrounding checks or construction already match this type.
  assert.match(reviewed.result as string, /Changed 1 file/);
});

test("law: Code Mode guidance names only tools that exist, in the plane it assigns them to", async (t) => {
  const declaredNames = (signatures: string) => new Set(
    [...signatures.matchAll(/^\s*([a-z_]+)\(args:/gm)].map((match) => match[1]!),
  );

  const cases: Array<{ surface: ToolSurfaceName; subagentsEnabled: boolean }> = [
    { surface: "codex", subagentsEnabled: true },
    { surface: "codex", subagentsEnabled: false },
    { surface: "claude", subagentsEnabled: true },
  ];

  for (const { surface, subagentsEnabled } of cases) {
    await t.test(`${surface}, subagents ${subagentsEnabled ? "on" : "off"}`, async (nested) => {
      // The fixture enables subagents exactly when provider availability is supplied.
      const context = await fixture(nested, subagentsEnabled
        ? { surface, experimentalCodeMode: true, uiEnabled: false, localAgentProviders: [] }
        : { surface, experimentalCodeMode: true, uiEnabled: false });

      const { tools } = await context.client.listTools();

      // open_workspace stays approval-free: it is the one call every session must make.
      assert.equal(tools.find((tool) => tool.name === "open_workspace")?.annotations?.readOnlyHint, true);

      const opened = await callOpen(context.client, context.project);

      // SAFETY: Code Mode open_workspace always returns both signature sets.
      const codeMode = structuredContent(opened).code_mode as { query_signatures: string; execute_only_signatures: string };
      const queryNames = declaredNames(codeMode.query_signatures);
      const executeOnlyNames = declaredNames(codeMode.execute_only_signatures);

      assert.ok(queryNames.size > 0 && executeOnlyNames.size > 0);
      assert.deepEqual([...queryNames].filter((name) => executeOnlyNames.has(name)), [], "the planes are disjoint");
      assert.equal(queryNames.has("agent_targets"), subagentsEnabled);
      assert.equal(executeOnlyNames.has("agent_run"), subagentsEnabled);

      // SAFETY: open_workspace returns text content blocks.
      const openedText = (opened.content as Array<{ type: string; text: string }>).map((block) => block.text).join("\n");
      const guidance = openedText.slice(openedText.indexOf("Code Mode:"), openedText.indexOf("--- tools.*"));

      assert.ok(guidance.length > 0, "open_workspace carries Code Mode guidance ahead of the signatures");

      const modelFacingProse = [
        context.client.getInstructions() ?? "",
        guidance,
        ...tools.map((tool) => tool.description ?? ""),
      ].join("\n");

      const referenced = new Set([
        ...[...modelFacingProse.matchAll(/\btools\.([a-z_]+)/g)].map((match) => match[1]!),
        ...[...modelFacingProse.matchAll(/\b((?:job|agent|workflow)_[a-z]+)\b/g)].map((match) => match[1]!),
      ]);

      // "tools.name(args)" is the calling convention, not a tool.
      referenced.delete("name");
      // job_id is a field of a shell tool's result, not a tool.
      referenced.delete("job_id");
      assert.ok(referenced.has("read") && referenced.has("search"), "guidance shows concrete read-only calls");

      for (const name of referenced) {
        assert.ok(
          queryNames.has(name) || executeOnlyNames.has(name),
          `guidance names ${name}, which ${surface} does not register (subagents ${subagentsEnabled ? "on" : "off"})`,
        );
      }

      // Everything guidance tells the model to batch inside query really is callable there.
      for (const name of ["read", "list", "search", "git_read", "job_status"]) {
        assert.ok(queryNames.has(name), `${name} must be a query tool`);
      }

      if (subagentsEnabled) assert.ok(referenced.has("agent_run"), "guidance teaches batched agent_run dispatch");

      assert.match(guidance, /Never poll[^.]*write_stdin[^.]*sleep[^.]*inside execute[^.]*job_id \(proc_<session_id>\)[^.]*wait/);

      // Read-only follow-up on a background command is steered to wait and job_log, never to another execute.
      for (const shellTool of ["bash", "exec_command", "write_stdin"].filter((name) => executeOnlyNames.has(name))) {
        const declaration = new RegExp(`/\\*\\*([^\\n]*)\\*/\\n\\s*${shellTool}\\(args:`).exec(codeMode.execute_only_signatures)?.[1] ?? "";

        assert.match(declaration, /proc_<session_id>[^.]*\bwait\b[^.]*tools\.job_log[^.]*query/, `${shellTool} names the approval-free way to follow a background command`);
        assert.doesNotMatch(declaration, /then poll with write_stdin/);
      }

      // git_read says what each operation compares and how to read a file at a commit, so neither needs a shell.
      const gitRead = /\/\*\*[^\n]*\*\/\n\s*git_read\(args: \{[\s\S]*?\n\}\)/.exec(codeMode.query_signatures)?.[0] ?? "";

      assert.match(gitRead, /diff \(unstaged changes; with ref/);
      assert.match(gitRead, /<commit>:<path>/);
    });
  }
});

test("Code Mode leaves the open_workspace schema unchanged when disabled", async (t) => {
  for (const surface of ["codex", "claude"] as const) {
    const plain = await fixture(t, { surface, uiEnabled: false });
    const listed = await plain.client.listTools();

    assert.equal(listed.tools.find((tool) => tool.name === "open_workspace")?.annotations?.readOnlyHint, true);

    for (const cqrsTool of ["query", "execute", "wait", "cancel"]) {
      assert.equal(listed.tools.some((tool) => tool.name === cqrsTool), false, `${surface} must not expose ${cqrsTool}`);
    }
  }

  const context = await fixture(t, { surface: "codex", uiEnabled: false });
  const { tools } = await context.client.listTools();
  const openWorkspace = tools.find((tool) => tool.name === "open_workspace");
  assert.ok(openWorkspace?.outputSchema?.properties);
  assert.equal("code_mode" in openWorkspace.outputSchema.properties, false);
});

test("experimental Code Mode waits for a long-running script via wait without restarting it", async (t) => {
  const context = await fixture(t, { experimentalCodeMode: true, uiEnabled: false });
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;

  const start = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      yield_time_ms: 0,
      code: `let s = await tools.exec_command({ cmd: "node -e \\"setTimeout(() => console.log('done'), 300)\\"", yield_time_ms: 0 });
        while (s.running) s = await tools.write_stdin({ session_id: s.session_id, yield_time_ms: 1000 });
        return s.exit_code;`,
    },
  }));

  assert.equal(start.running, true);
  assert.equal(isJsonString(start.execution_id), true);

  const waited = structuredContent(await context.client.callTool({
    name: "wait",
    arguments: {
      workspace_id: workspaceId,
      // SAFETY: Checked above with isJsonString.
      ids: [start.execution_id as string],
      mode: "all",
      yield_time_ms: 5000,
    },
  }));

  assert.equal(waited.done, true);
  // SAFETY: WaitResult always contains jobs matching the requested ids.
  const finished = (waited.jobs as Array<{ status: string; result: WireInput; calls: Array<{ tool: string }> }>)[0]!;
  assert.equal(finished.status, "completed");
  assert.equal(finished.result, 0);
  assert.deepEqual(endTools(finished), [
    "exec_command", "write_stdin",
  ]);
});

test("a yielding shell tool names its job_id in Code Mode and keeps the plain session text elsewhere", async (t) => {
  interface YieldedProcess { session_id: number; job_id: string; running: boolean; result: string }

  for (const surface of ["codex", "claude"] as const) {
    const context = await fixture(t, { surface, experimentalCodeMode: true, uiEnabled: false });
    // SAFETY: The surrounding checks or construction already match this type.
    const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;

    const start = surface === "claude"
      ? `tools.bash({ command: "sleep 30", yield_time_ms: 0 })`
      : `tools.exec_command({ cmd: "sleep 30", yield_time_ms: 0 })`;

    const executed = structuredContent(await context.client.callTool({
      name: "execute",
      arguments: {
        workspace_id: workspaceId,
        code: `const started = await ${start};
          const polled = await tools.write_stdin({ session_id: started.session_id, yield_time_ms: 0 });
          return { started, polled };`,
      },
    }));

    assert.equal(executed.status, "completed", String(executed.error));
    // SAFETY: The script returns the two process tool results.
    const { started, polled } = unsafeNarrow<{ started: YieldedProcess; polled: YieldedProcess }>(executed.value);
    const jobId = `proc_${started.session_id}`;

    for (const yielded of [started, polled]) {
      assert.equal(yielded.running, true);
      assert.equal(yielded.job_id, jobId, `${surface} returns the job handle in structured content`);
      assert.match(yielded.result, new RegExp(`job_id: ${jobId}\\b`));
      assert.match(yielded.result, /read-only wait tool[^.]*tools\.job_log[^.]*query[^.]*instead of looping write_stdin or sleep inside execute/);
      assert.doesNotMatch(yielded.result, /Process running with session ID/);
    }

    const cancelled = structuredContent(await context.client.callTool({
      name: "cancel",
      arguments: { workspace_id: workspaceId, ids: [jobId] },
    }));

    // SAFETY: cancel returns snapshots for the cancelled handles.
    const job = (cancelled.jobs as Array<{ id: string; status: string; running: boolean }>)[0]!;

    assert.deepEqual([job.id, job.status, job.running], [jobId, "cancelled", false]);
  }

  // Outside Code Mode there is no wait tool to steer to: the text is the unchanged session line.
  const plain = await fixture(t, { surface: "codex", uiEnabled: false });
  // SAFETY: The surrounding checks or construction already match this type.
  const plainWorkspaceId = structuredContent(await callOpen(plain.client, plain.project)).workspace_id as string;

  const running = structuredContent(await plain.client.callTool({
    name: "exec_command",
    arguments: { workspace_id: plainWorkspaceId, cmd: "sleep 30", yield_time_ms: 0 },
  }));

  assert.equal(running.result, `Process running with session ID ${String(running.session_id)}.`);
  assert.equal("job_id" in running, false, "a surface without wait and cancel is given no job handle");

  const plainTools = (await plain.client.listTools()).tools;

  for (const tool of plainTools.filter((entry) => entry.name === "exec_command" || entry.name === "write_stdin")) {
    assert.equal("job_id" in (tool.outputSchema?.properties ?? {}), false, `${tool.name} declares no job_id outside Code Mode`);
  }

  assert.equal(plainTools.some((entry) => entry.name === "wait" || entry.name === "cancel"), false);

  const interrupted = structuredContent(await plain.client.callTool({
    name: "write_stdin",
    arguments: { workspace_id: plainWorkspaceId, session_id: running.session_id, chars: "\u0003", yield_time_ms: 5_000 },
  }));

  assert.equal(interrupted.running, false);
  assert.equal(interrupted.job_id, undefined, "a finished process has no session and so no job handle");
  assert.doesNotMatch(String(interrupted.result), /job_id/);
});

function endTools(snapshot: { calls: Array<{ tool: string }> }): string[] {
  return snapshot.calls.map((call) => call.tool).slice(0, 2);
}

test("experimental Code Mode wait(mode: 'any') handles heterogeneous handles and query reads job_status and job_log over MCP", async (t) => {
  const context = await fixture(t, { experimentalCodeMode: true, uiEnabled: false });
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;

  const slowExec = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: "while (true) {}",
      yield_time_ms: 0,
    },
  }));

  const procExec = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: `const s = await tools.exec_command({ cmd: "node -e \\"console.log('proc-log-ok')\\"" });
        return s.session_id;`,
    },
  }));

  assert.equal(slowExec.running, true);
  assert.equal(procExec.status, "completed");

  const queriedStatus = structuredContent(await context.client.callTool({
    name: "query",
    arguments: {
      workspace_id: workspaceId,
      code: `const st = await tools.job_status({ id: ${JSON.stringify(slowExec.execution_id)} });
        const log = await tools.job_log({ id: ${JSON.stringify(procExec.execution_id)} });
        return { running: st.job.running, logTotalBytes: log.total_bytes };`,
    },
  }));

  assert.equal(queriedStatus.status, "completed");
  // SAFETY: The surrounding checks or construction already match this type.
  const qVal = queriedStatus.value as { running: boolean; logTotalBytes: number };
  assert.equal(qVal.running, true);
  assert.equal(isJsonNumber(qVal.logTotalBytes), true);

  const fastFinish = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      yield_time_ms: 0,
      code: `await tools.exec_command({ cmd: "node -e \\"setTimeout(() => console.log('fast'), 30)\\"" });
        return "fast-done";`,
    },
  }));

  const anyWait = structuredContent(await context.client.callTool({
    name: "wait",
    arguments: {
      workspace_id: workspaceId,
      ids: [
        // SAFETY: Both execute calls above return string execution_id handles.
        slowExec.execution_id as string,
        // SAFETY: Both execute calls above return string execution_id handles.
        fastFinish.execution_id as string,
      ],
      mode: "any",
      yield_time_ms: 5_000,
    },
  }));

  assert.equal(anyWait.done, true);
  assert.equal(anyWait.mode, "any");
  assert.deepEqual(anyWait.completed_ids, [fastFinish.execution_id]);
  assert.deepEqual(anyWait.running_ids, [slowExec.execution_id]);

  await context.client.callTool({
    name: "cancel",
    arguments: {
      workspace_id: workspaceId,
      // SAFETY: Slow execution handle is returned by execute.
      ids: [slowExec.execution_id as string],
    },
  });
});

test("experimental Code Mode rejects invalid tool inputs and interrupts runaway scripts via cancel and wait", async (t) => {
  const context = await fixture(t, { experimentalCodeMode: true, uiEnabled: false });
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;

  const invalid = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: { workspace_id: workspaceId, code: 'return await tools.read({ offset: -1 })' },
  }));

  assert.equal(invalid.status, "failed");
  // SAFETY: The surrounding checks or construction already match this type.
  assert.match(invalid.error as string, /path/);

  const start = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: { workspace_id: workspaceId, code: "while (true) {}", yield_time_ms: 0 },
  }));

  assert.equal(start.running, true);
  await context.client.callTool({
    name: "cancel",
    arguments: {
      workspace_id: workspaceId,
      // SAFETY: execution_id is returned on every execute response.
      ids: [start.execution_id as string],
    },
  });

  const cancelledWait = structuredContent(await context.client.callTool({
    name: "wait",
    arguments: {
      workspace_id: workspaceId,
      // SAFETY: execution_id is returned on every execute response.
      ids: [start.execution_id as string],
    },
  }));

  assert.equal(cancelledWait.done, true);
  // SAFETY: WaitResult always contains jobs matching the requested ids.
  assert.equal((cancelledWait.jobs as Array<{ status: string }>)[0]!.status, "cancelled");
});

// The command appends to `ticks` until stopped; its exec_command call is still awaiting its first result.
const TICKING_SCRIPT = `await tools.exec_command({ cmd: "while true; do echo tick >> ticks; sleep 0.02; done", yield_time_ms: 10000 }); return "unreachable";`;

async function assertStopsGrowing(path: string): Promise<void> {
  const size = (await stat(path)).size;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await stat(path)).size, size, `${path} kept growing after the command was stopped`);
}

test("cancelling Code Mode stops a command whose exec_command call has not returned", async (t) => {
  const context = await fixture(t, { experimentalCodeMode: true, uiEnabled: false });
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;

  const start = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: { workspace_id: workspaceId, code: TICKING_SCRIPT, yield_time_ms: 0 },
  }));

  await waitForFile(join(context.project, "ticks"));

  const cancelled = structuredContent(await context.client.callTool({
    name: "cancel",
    arguments: {
      workspace_id: workspaceId,
      // SAFETY: execution_id is returned on every execute response.
      ids: [start.execution_id as string],
    },
  }));

  // SAFETY: cancel returns WaitResult-compatible job snapshot list.
  assert.equal((cancelled.jobs as Array<{ status: string }>)[0]!.status, "cancelled");
  await assertStopsGrowing(join(context.project, "ticks"));
});

test("closing the MCP server stops running Code Mode scripts and their commands", async (t) => {
  const context = await fixture(t, { experimentalCodeMode: true, uiEnabled: false });
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;
  await context.client.callTool({
    name: "execute",
    arguments: { workspace_id: workspaceId, code: TICKING_SCRIPT, yield_time_ms: 0 },
  });
  await waitForFile(join(context.project, "ticks"));

  await context.close();
  await assertStopsGrowing(join(context.project, "ticks"));
});

test("Code Mode rejects scripts beyond the server-wide running limit", async (t) => {
  const context = await fixture(t, { experimentalCodeMode: true, uiEnabled: false });
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;

  const execute = () => context.client.callTool({
    name: "execute",
    arguments: { workspace_id: workspaceId, code: "while (true) {}", yield_time_ms: 0 },
  });

  const running = [];

  for (let index = 0; index < MAX_RUNNING_EXECUTIONS; index += 1) {
    // SAFETY: The surrounding checks or construction already match this type.
    running.push(structuredContent(await execute()).execution_id as string);
  }

  const rejected = await execute();
  assert.equal(rejected.isError, true);
  assert.match(
    JSON.stringify(rejected.content),
    new RegExp(`already running ${MAX_RUNNING_EXECUTIONS} Code Mode scripts.*wait.*cancel`),
  );

  await context.client.callTool({
    name: "cancel",
    arguments: { workspace_id: workspaceId, ids: [running[0]!] },
  });
  assert.equal(structuredContent(await execute()).status, "running");
});

test("model-facing tool schemas use snake_case recursively", async (t) => {
  for (const surface of ["claude", "codex"] as const) {
    await t.test(surface, async (nested) => {
      const context = await fixture(nested, { surface, uiEnabled: false });
      const tools = await context.client.listTools();

      const invalidPaths = tools.tools.flatMap((tool) => [
        ...schemaPropertyPaths(tool.inputSchema)
          .filter(({ key }) => !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key))
          .map(({ path }) => `${tool.name}.input.${path}`),
        ...schemaPropertyPaths(tool.outputSchema)
          .filter(({ key }) => !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key))
          .map(({ path }) => `${tool.name}.output.${path}`),
      ]);

      assert.deepEqual(invalidPaths, []);
    });
  }
});

test("process tools bound model-facing yield windows to configured maxYieldMs (default 55 seconds)", async (t) => {
  const defaultContext = await fixture(t, { surface: "codex", uiEnabled: false });
  const defaultTools = await defaultContext.client.listTools();

  for (const toolName of ["exec_command", "write_stdin"] as const) {
    const tool = defaultTools.tools.find(({ name }) => name === toolName);

    // SAFETY: The surrounding checks or construction already match this type.
    const yieldSchema = tool?.inputSchema?.properties?.yield_time_ms as {
      maximum?: number;
      description?: string;
    } | undefined;

    assert.equal(yieldSchema?.maximum, 55_000);
    assert.match(yieldSchema?.description ?? "", /maximum 55000/i);
  }

  const customContext = await fixture(t, {
    surface: "claude",
    uiEnabled: false,
    processes: { defaultExecYieldMs: 15_000, defaultPollYieldMs: 20_000, maxYieldMs: 40_000 },
  });

  const customTools = await customContext.client.listTools();
  const bashTool = customTools.tools.find(({ name }) => name === "bash");

  // SAFETY: The surrounding checks or construction already match this type.
  const bashYieldSchema = bashTool?.inputSchema?.properties?.yield_time_ms as {
    maximum?: number;
    description?: string;
  } | undefined;

  assert.equal(bashYieldSchema?.maximum, 40_000);
  assert.match(bashYieldSchema?.description ?? "", /Defaults to 15000, maximum 40000/);
});

test("Code Mode preserves the Claude tool surface and runs bash synchronously inside execute", async (t) => {
  const context = await fixture(t, {
    surface: "claude",
    experimentalCodeMode: true,
    uiEnabled: false,
    processes: { defaultExecYieldMs: 80, defaultPollYieldMs: 80, maxYieldMs: 2_000 },
  });

  const opened = await callOpen(context.client, context.project, "claude-codemode");
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(opened).workspace_id as string;
  // SAFETY: The surrounding checks or construction already match this type.
  const codeMode = structuredContent(opened).code_mode as { execute_only_signatures: string };
  assert.match(codeMode.execute_only_signatures, /bash\(/);
  assert.match(codeMode.execute_only_signatures, /edit\(/);
  assert.match(codeMode.execute_only_signatures, /write\(/);
  assert.doesNotMatch(codeMode.execute_only_signatures, /apply_patch\(/);

  // Outer execute yields at 80ms, then completes cleanly on wait while inner tools.bash waited synchronously past 80ms.
  const started = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: `const res = await tools.bash({ command: "node -e \\"setTimeout(() => console.log('claude-sync-ok'), 180)\\"" });
        return res.result;`,
    },
  }));

  assert.equal(started.running, true);
  assert.equal(isJsonString(started.execution_id), true);

  const waitRes = structuredContent(await context.client.callTool({
    name: "wait",
    arguments: {
      workspace_id: workspaceId,
      // SAFETY: Checked above with isJsonString.
      ids: [started.execution_id as string],
      mode: "all",
      yield_time_ms: 2_000,
    },
  }));

  assert.equal(waitRes.done, true);
  // SAFETY: wait returns one snapshot per requested id.
  const finished = (waitRes.jobs as Array<{ status: string; result: string; calls: Array<{ tool: string }> }>)[0]!;
  assert.equal(finished.status, "completed");
  assert.match(finished.result, /claude-sync-ok/);
  assert.deepEqual(finished.calls.map((call) => call.tool), ["bash"]);
});

test("Code Mode honors configured command timeouts and emits tool_call logs for query/execute/wait/cancel", async (t) => {
  const loggedLines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;

  console.log = (...args: unknown[]) => { loggedLines.push(args.map(String).join(" ")); };

  console.warn = (...args: unknown[]) => { loggedLines.push(args.map(String).join(" ")); };

  t.after(() => {
    console.log = origLog;
    console.warn = origWarn;
  });

  const context = await fixture(t, {
    surface: "claude",
    experimentalCodeMode: true,
    uiEnabled: false,
    logging: { level: "info", format: "json", toolCalls: true },
    processes: {
      defaultExecYieldMs: 50,
      defaultPollYieldMs: 50,
      maxYieldMs: 1_000,
      defaultCommandTimeoutSeconds: 1,
      maxCommandTimeoutSeconds: 2,
      maxScriptMs: 5_000,
    },
  });

  const opened = await callOpen(context.client, context.project, "codemode-timeouts");
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(opened).workspace_id as string;
  // SAFETY: The surrounding checks or construction already match this type.
  const signatures = (structuredContent(opened).code_mode as { execute_only_signatures: string }).execute_only_signatures;
  assert.match(signatures, /Defaults to 1, max 2\./);
  assert.match(signatures, /\(max 5000\)/);

  const queried = structuredContent(await context.client.callTool({
    name: "query",
    arguments: {
      workspace_id: workspaceId,
      code: "return await tools.job_list({});",
    },
  }));

  assert.equal(queried.status, "completed");

  const started = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: "await tools.bash({ command: 'sleep 5' });",
    },
  }));

  assert.equal(started.running, true);
  // SAFETY: The surrounding checks or construction already match this type.
  const executionId = started.execution_id as string;

  const cancelled = structuredContent(await context.client.callTool({
    name: "cancel",
    arguments: { workspace_id: workspaceId, ids: [executionId] },
  }));

  // SAFETY: cancel returns snapshots for the cancelled handles.
  assert.equal((cancelled.jobs as Array<{ status: string }>)[0]!.status, "cancelled");

  const waited = structuredContent(await context.client.callTool({
    name: "wait",
    arguments: { workspace_id: workspaceId, ids: [executionId] },
  }));

  assert.equal(waited.done, true);

  const finished = structuredContent(await context.client.callTool({
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: "return 'ok';",
      yield_time_ms: 1_000,
    },
  }));

  assert.equal(finished.status, "completed");

  // A call that fails before its handler logs anything still leaves a tool_call event.
  const deniedOpen = await callOpen(context.client, join(context.project, "..", "..", "outside-allowed-roots"));

  assert.equal(deniedOpen.isError, true);

  const unknownWorkspace = await context.client.callTool({ name: "show_changes", arguments: { workspace_id: "ws_missing" } });

  assert.equal(unknownWorkspace.isError, true);

  const toolCalls = loggedLines
    .flatMap((line) => {
      try {
        // SAFETY: The surrounding checks or construction already match this type.
        return [JSON.parse(line) as JsonObject];
      } catch {
        return [];
      }
    })
    .filter((entry) => entry.event === "tool_call");

  assert.ok(toolCalls.some((entry) => entry.tool === "query" && entry.status === "completed"));
  assert.ok(toolCalls.some((entry) => entry.tool === "execute" && entry.executionId === executionId && entry.status === "running"));
  assert.ok(toolCalls.some((entry) => entry.tool === "cancel" && entry.executionId === executionId && entry.status === "cancelled"));
  assert.ok(toolCalls.some((entry) => entry.tool === "wait" && entry.executionId === executionId && entry.status === "completed"));
  assert.ok(toolCalls.some((entry) => entry.tool === "execute" && entry.executionId === finished.execution_id && entry.status === "completed"));
  assert.ok(toolCalls.some((entry) => entry.tool === "open_workspace" && entry.success === true && entry.workspaceId === workspaceId));
  assert.ok(toolCalls.some((entry) => entry.tool === "open_workspace" && entry.success === false && isJsonString(entry.error)));
  assert.ok(toolCalls.some((entry) => entry.tool === "show_changes" && entry.success === false && entry.workspaceId === "ws_missing"));

  // Exactly one event per host call: a handler that logs its own outcome is not logged twice.
  for (const tool of ["query", "wait", "cancel"]) {
    assert.equal(toolCalls.filter((entry) => entry.tool === tool).length, 1, `${tool} is logged once`);
  }

  assert.equal(toolCalls.filter((entry) => entry.tool === "open_workspace").length, 2);
});

test("an inner tool error that fails its script reaches no tool_call event with the argument it echoes", async (t) => {
  const loggedLines: string[] = [];
  const original = { log: console.log, warn: console.warn };
  const capture = (...args: unknown[]): void => { loggedLines.push(args.map(String).join(" ")); };

  console.log = capture;
  console.warn = capture;

  t.after(() => {
    console.log = original.log;
    console.warn = original.warn;
  });

  const context = await fixture(t, {
    surface: "codex",
    experimentalCodeMode: true,
    uiEnabled: false,
    logging: { level: "info", format: "json", toolCalls: true },
  });

  const secret = "SECRET_TOKEN_9f3a7c";
  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(await callOpen(context.client, context.project)).workspace_id as string;
  const code = `return await tools.search({ pattern: "(${secret}[" });`;

  for (const name of ["query", "execute"]) {
    const failed = structuredContent(await context.client.callTool({ name, arguments: { workspace_id: workspaceId, code } }));

    assert.equal(failed.status, "failed");
    assert.match(String(failed.error), new RegExp(secret), `${name} still returns the real error to its caller`);
  }

  const toolCalls = loggedLines
    .flatMap((line) => {
      try {
        // SAFETY: JSON log lines are objects.
        return [JSON.parse(line) as JsonObject];
      } catch {
        return [];
      }
    })
    .filter((entry) => entry.event === "tool_call" && entry.success === false);

  assert.deepEqual(toolCalls.map((entry) => entry.tool), ["search", "query", "search", "execute"]);

  for (const entry of toolCalls) assert.match(String(entry.error), /\[redacted\]/, `${String(entry.tool)} logs the redacted error`);

  assert.equal(loggedLines.some((line) => line.includes(secret)), false, "no log line carries the pattern");
});

test("Claude edit and bash tools accept snake_case runtime inputs", async (t) => {
  const context = await fixture(t, { surface: "claude", uiEnabled: false });

  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "snake-case-claude"),
  ).workspace_id;

  assert.equal(isJsonString(workspaceId), true);

  await writeFile(join(context.project, "note.txt"), "before\n");
  await mkdir(join(context.project, "nested"));

  const edited = await context.client.callTool({
    name: "edit",
    arguments: {
      workspace_id: workspaceId,
      path: "note.txt",
      edits: [{ old_text: "before", new_text: "after" }],
    },
  });

  assert.equal(edited.isError, undefined);
  assert.equal(await readFile(join(context.project, "note.txt"), "utf8"), "after\n");

  const shell = structuredContent(await context.client.callTool({
    name: "bash",
    arguments: {
      workspace_id: workspaceId,
      command: "pwd",
      working_directory: "nested",
    },
  }));

  // SAFETY: The surrounding checks or construction already match this type.
  assert.match(shell.result as string, /nested/i);
});

test("read rejects a symlink that leaves the workspace", async (t) => {
  const context = await fixture(t, { surface: "claude", uiEnabled: false });
  const outside = await mkdtemp(join(tmpdir(), "devspace-server-outside-test-"));
  t.after(async () => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.txt"), "outside secret\n");

  const outsideLink = join(context.project, "outside-link");
  await symlink(outside, outsideLink, platform() === "win32" ? "junction" : "dir");

  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "symlink-read"),
  ).workspace_id;

  assert.equal(isJsonString(workspaceId), true);

  const result = await context.client.callTool({
    name: "read",
    arguments: { workspace_id: workspaceId, path: "outside-link/secret.txt" },
  });

  assert.equal(result.isError, true);
});

test("write rejects a new file through a symlink that leaves the workspace", async (t) => {
  const context = await fixture(t, { surface: "claude", uiEnabled: false });
  const outside = await mkdtemp(join(tmpdir(), "devspace-server-outside-test-"));
  t.after(async () => rm(outside, { recursive: true, force: true }));

  const outsideLink = join(context.project, "outside-link");
  await symlink(outside, outsideLink, platform() === "win32" ? "junction" : "dir");

  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "symlink-write"),
  ).workspace_id;

  assert.equal(isJsonString(workspaceId), true);

  const result = await context.client.callTool({
    name: "write",
    arguments: {
      workspace_id: workspaceId,
      path: "outside-link/new.txt",
      content: "escaped\n",
    },
  });

  assert.equal(result.isError, true);
  await assert.rejects(access(join(outside, "new.txt")));
});

test("UI metadata is limited to workspace and aggregate review", async (t) => {
  for (const uiEnabled of [true, false]) {
    await t.test(uiEnabled ? "enabled" : "disabled", async (nested) => {
      const context = await fixture(nested, { surface: "claude", uiEnabled });
      const tools = await context.client.listTools();

      const toolsWithUi = tools.tools
        // SAFETY: The surrounding checks or construction already match this type.
        .filter((tool) => Boolean(isJsonObject(tool._meta) ? tool._meta.ui : undefined))
        .map((tool) => tool.name)
        .sort();

      assert.deepEqual(toolsWithUi, uiEnabled ? ["open_workspace", "show_changes"] : []);
    });
  }
});

test("show_changes reviews an unborn repository through the MCP tool surface", async (t) => {
  const context = await fixture(t, { uiEnabled: false });
  await git(context.project, ["init"]);

  const opened = structuredContent(await callOpen(context.client, context.project, "unborn-review"));
  const workspaceId = opened.workspace_id;
  assert.equal(isJsonString(workspaceId), true);
  assert.deepEqual(opened.review, { available: true });

  await writeFile(join(context.project, "created-after-open.txt"), "new file\n");

  const review = await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  });

  const card = responseCard(review);

  assert.deepEqual(card.files, [
    {
      path: "created-after-open.txt",
      type: "new",
      additions: 1,
      removals: 0,
    },
  ]);
  assert.match(
    // SAFETY: The surrounding checks or construction already match this type.
    ((card.payload as { patch?: string } | undefined)?.patch) ?? "",
    /new file/,
  );
  await assert.rejects(() => execFileAsync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: context.project,
  }));
});

test("show_changes keeps model output compact and preserves the rich review card", async (t) => {
  const context = await fixture(t, { git: true, uiEnabled: false });

  const opened = structuredContent(
    await callOpen(context.client, context.project, "review"),
  );

  const workspaceId = opened.workspace_id;
  assert.equal(isJsonString(workspaceId), true);

  await writeFile(join(context.project, "README.md"), "goodbye\n");

  const review = await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  });

  const structured = structuredContent(review);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.equal((review._meta as JsonObject | undefined)?.tool, undefined);

  assert.equal(structured.workspace_id, workspaceId);
  assert.equal("workspaceId" in structured, false);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.match(structured.review_ref as string, /^[0-9a-f]{40,64}$/);
  assert.equal("summary" in structured, false);
  assert.equal("files" in structured, false);
  assert.equal("patch" in structured, false);

  const card = responseCard(review);
  assert.deepEqual(card.summary, {
    files: 1,
    additions: 1,
    removals: 1,
  });
  assert.deepEqual(card.files, [
    {
      path: "README.md",
      type: "change",
      additions: 1,
      removals: 1,
    },
  ]);
  assert.match(
    // SAFETY: The surrounding checks or construction already match this type.
    ((card.payload as { patch?: string } | undefined)?.patch) ?? "",
    /-hello\n\+goodbye/,
  );

  const tools = await context.client.listTools();

  const outputProperties = tools.tools.find((tool) => tool.name === "show_changes")
    ?.outputSchema?.properties;

  assert.ok(outputProperties && "workspace_id" in outputProperties);
  assert.equal(outputProperties && "workspaceId" in outputProperties, false);
  assert.ok(outputProperties && "review_ref" in outputProperties);
  assert.equal(outputProperties && "summary" in outputProperties, false);
  assert.equal(outputProperties && "files" in outputProperties, false);
  assert.equal(outputProperties && "patch" in outputProperties, false);

  const inputProperties = tools.tools.find((tool) => tool.name === "show_changes")
    ?.inputSchema?.properties;

  assert.equal(inputProperties && "reviewRef" in inputProperties, false);
});

test("show_changes can reopen a historical review without advancing the checkpoint", async (t) => {
  const context = await fixture(t, { git: true });

  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "review-history"),
  ).workspace_id;

  assert.equal(isJsonString(workspaceId), true);

  await writeFile(join(context.project, "README.md"), "first\n");

  const first = structuredContent(await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  }));

  const reviewRef = first.review_ref;
  assert.equal(isJsonString(reviewRef), true);

  await writeFile(join(context.project, "README.md"), "second\n");

  // SAFETY: The surrounding checks or construction already match this type.
  const reopened = await context.client.callTool(unsafeNarrow<Parameters<Client["callTool"]>[0]>({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
    _meta: { "devspace/reviewRef": reviewRef },
  }));

  assert.equal(structuredContent(reopened).review_ref, reviewRef);
  assert.match(
    // SAFETY: The surrounding checks or construction already match this type.
    String((() => {
      const payload = responseCard(reopened).payload;

      return isJsonObject(payload) ? payload.patch ?? "" : "";
    })()),
    /\+first/,
  );

  const current = await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  });

  assert.match(
    // SAFETY: The surrounding checks or construction already match this type.
    String((() => {
      const payload = responseCard(current).payload;

      return isJsonObject(payload) ? payload.patch ?? "" : "";
    })()),
    /-first\n\+second/,
  );
});

test("workspace activity records turns between review checkpoints", async (t) => {
  const context = await fixture(t, { git: true, captureActivity: true });
  const activity = context.activity!;

  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "activity-turns"),
  ).workspace_id as string;

  const patch = (from: string, to: string) => context.client.callTool({
    name: "apply_patch",
    arguments: {
      workspace_id: workspaceId,
      patch: `*** Begin Patch\n*** Update File: README.md\n@@\n-${from}\n+${to}\n*** End Patch`,
    },
  });

  // SAFETY: The surrounding checks or construction already match this type.
  const showChanges = async () => structuredContent(await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  })).review_ref as string;

  await patch("hello", "hello turn one");
  const firstRef = await showChanges();
  await patch("hello turn one", "hello turn two");
  await context.client.callTool({
    name: "exec_command",
    arguments: { workspace_id: workspaceId, cmd: "printf activity" },
  });
  const secondRef = await showChanges();
  // SAFETY: The surrounding checks or construction already match this type.
  await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
    _meta: { "devspace/reviewRef": firstRef },
  } as Parameters<Client["callTool"]>[0]);

  const turns = listWorkspaceTurns(activity, workspaceId);
  assert.deepEqual(
    turns.map(({ sequence, status, reviewRef }) => ({ sequence, status, reviewRef })),
    [
      { sequence: 3, status: "open", reviewRef: undefined },
      { sequence: 2, status: "closed", reviewRef: secondRef },
      { sequence: 1, status: "closed", reviewRef: firstRef },
    ],
  );
  assert.deepEqual(
    listTurnToolCalls(activity, workspaceId, 1)?.map((call) => call.toolName),
    ["open_workspace", "apply_patch", "show_changes"],
  );
  assert.deepEqual(
    listTurnToolCalls(activity, workspaceId, 2)?.map((call) => call.toolName),
    ["apply_patch", "exec_command", "show_changes"],
  );
  assert.equal(listTurnToolCalls(activity, workspaceId, 3)?.[0]?.origin, "card");

  const secondDiff = await readTurnDiff(activity, workspaceId, 2);
  assert.equal(secondDiff?.status, "available");

  if (secondDiff?.status === "available") {
    assert.match(secondDiff.review.patch, /-hello turn one\n\+hello turn two/);
    assert.doesNotMatch(secondDiff.review.patch, /^-hello$/m);
  }

  assert.deepEqual(await readTurnDiff(activity, workspaceId, 3), { status: "open" });

  const pinned = await execFileAsync("git", ["for-each-ref", "--format=%(refname)", "refs/devspace/review"], {
    cwd: context.project,
  });

  for (const ref of [firstRef, secondRef]) assert.match(pinned.stdout, new RegExp(`/checkpoints/${ref}$`, "m"));

  const [listed] = await listActivityWorkspaces(activity);
  assert.equal(listed?.workspaceId, workspaceId);
  assert.equal(listed?.turns, 3);
});

test("open_workspace keeps lifecycle flags out of model output and preserves complete card metadata", async (t) => {
  const providerNote = "available";

  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true, note: providerNote }],
  });

  const first = await callOpen(context.client, context.project, "chat-1");
  const repeated = await callOpen(context.client, context.project, "chat-1");
  // SAFETY: The surrounding checks or construction already match this type.
  assert.equal((first._meta as JsonObject | undefined)?.tool, undefined);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.equal((repeated._meta as JsonObject | undefined)?.tool, undefined);

  const tools = await context.client.listTools();
  const openTool = tools.tools.find((tool) => tool.name === "open_workspace");
  // SAFETY: The surrounding checks or construction already match this type.
  const outputProperties = (openTool?.outputSchema as { properties?: JsonObject } | undefined)?.properties;
  assert.ok(outputProperties && "workspace_id" in outputProperties);
  assert.equal(outputProperties && "workspaceId" in outputProperties, false);
  assert.equal(outputProperties && "workspaceReused" in outputProperties, false);
  assert.equal(outputProperties && "includeBootstrapContext" in outputProperties, false);

  // SAFETY: The surrounding checks or construction already match this type.
  const providerSchema = outputProperties?.agent_providers as {
    items?: { properties?: JsonObject };
  } | undefined;

  assert.ok(providerSchema?.items?.properties?.note);

  const firstStructured = structuredContent(first);
  assert.equal(isJsonString(firstStructured.workspace_id), true);
  assert.equal("workspaceId" in firstStructured, false);
  assert.equal(firstStructured.workspace_id, structuredContent(repeated).workspace_id);
  assert.ok(Array.isArray(firstStructured.agents_files));
  assert.ok(Array.isArray(firstStructured.available_agents_files));
  assert.ok(Array.isArray(firstStructured.skills));
  assert.ok(Array.isArray(firstStructured.agent_providers));
  assert.equal(
    // SAFETY: The surrounding checks or construction already match this type.
    (firstStructured.agent_providers as Array<JsonObject>)[0]?.id,
    "codex",
  );
  assert.equal(
    // SAFETY: The surrounding checks or construction already match this type.
    (firstStructured.agent_providers as Array<JsonObject>)[0]?.note,
    providerNote,
  );
  assert.ok(Array.isArray(firstStructured.agents));
  assert.ok(Array.isArray(firstStructured.skill_diagnostics));
  assert.equal("workspaceReused" in firstStructured, false);
  assert.equal("includeBootstrapContext" in firstStructured, false);

  const repeatedStructured = structuredContent(repeated);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.match(firstStructured.instruction as string, /workspace_id/);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.match(repeatedStructured.instruction as string, /workspace_id/);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.doesNotMatch(firstStructured.instruction as string, /workspaceId/);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.doesNotMatch(repeatedStructured.instruction as string, /workspaceId/);
  assert.equal(repeatedStructured.agents_files, undefined);
  assert.equal(repeatedStructured.available_agents_files, undefined);
  assert.equal(repeatedStructured.skills, undefined);
  assert.equal(repeatedStructured.agent_providers, undefined);
  assert.equal(repeatedStructured.agents, undefined);
  assert.equal(repeatedStructured.skill_diagnostics, undefined);
  assert.equal("workspaceReused" in repeatedStructured, false);
  assert.equal("includeBootstrapContext" in repeatedStructured, false);

  const card = responseCard(repeated);
  assert.equal(card.workspaceReused, true);
  assert.equal(card.includeBootstrapContext, false);
  assert.ok(Array.isArray(card.agentsFiles));
  assert.ok(Array.isArray(card.availableAgentsFiles));
  assert.ok(Array.isArray(card.skills));
  assert.ok(Array.isArray(card.agentProviders));
  assert.equal(
    // SAFETY: The surrounding checks or construction already match this type.
    (card.agentProviders as Array<JsonObject>)[0]?.note,
    providerNote,
  );
  assert.ok(Array.isArray(card.agents));
});

test("open_workspace refreshes provider availability for each catalog", async (t) => {
  let available = false;

  const context = await fixture(t, {
    localAgentProviders: () => [{ name: "codex", available }],
  });

  const unavailable = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  assert.deepEqual(unavailable.agent_providers, []);
  assert.deepEqual(unavailable.agents, []);

  available = true;
  const usable = structuredContent(await callOpen(context.client, context.project, "chat-2"));
  assert.equal(
    // SAFETY: The surrounding checks or construction already match this type.
    (usable.agent_providers as Array<JsonObject>)[0]?.id,
    "codex",
  );
  assert.equal(
    // SAFETY: The surrounding checks or construction already match this type.
    (usable.agents as Array<JsonObject>)[0]?.name,
    "reviewer",
  );
});

test("open_workspace omits providers disabled by configuration", async (t) => {
  const context = await fixture(t, {
    localAgentProviders: [
      { name: "codex", available: true },
      { name: "claude", available: true },
    ],
    subagents: {
      enabled: true,
      instructions: "on-demand",
      providers: [
        { id: "codex", driver: "codex", enabled: true },
        { id: "claude", driver: "claude", enabled: false },
      ],
    },
  });

  const opened = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  assert.deepEqual(
    // SAFETY: The surrounding checks or construction already match this type.
    (opened.agent_providers as Array<JsonObject>).map((provider) => provider.id),
    ["codex"],
  );
});

test("open_workspace advertises subagent instructions on demand by default", async (t) => {
  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true }],
  });

  const opened = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  // SAFETY: The surrounding checks or construction already match this type.
  const skills = opened.skills as Array<JsonObject>;
  assert.equal(skills.some((skill) => skill.name === "subagents"), true);
  assert.doesNotMatch(String(opened.instruction), /# DevSpace subagents/);
});

test("open_workspace preloads subagent instructions when configured", async (t) => {
  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true }],
    subagents: {
      enabled: true,
      instructions: "preload",
      providers: [{ id: "codex", driver: "codex", enabled: true }],
    },
  });

  const opened = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  // SAFETY: The surrounding checks or construction already match this type.
  const skills = opened.skills as Array<JsonObject>;
  assert.equal(skills.some((skill) => skill.name === "subagents"), false);
  assert.match(String(opened.instruction), /# DevSpace subagents/);
});

test("open_workspace scopes checkout reuse to OpenAI session metadata", async (t) => {
  const context = await fixture(t);
  const first = await callOpen(context.client, context.project, "chat-1");
  const repeated = await callOpen(context.client, context.project, "chat-1");
  const otherSession = await callOpen(context.client, context.project, "chat-2");
  const unscoped = await callOpen(context.client, context.project);

  assert.equal(structuredContent(repeated).workspace_id, structuredContent(first).workspace_id);
  assert.equal(structuredContent(repeated).agents_files, undefined);
  assert.notEqual(structuredContent(otherSession).workspace_id, structuredContent(first).workspace_id);
  assert.notEqual(structuredContent(unscoped).workspace_id, structuredContent(first).workspace_id);
  assert.ok(Array.isArray(structuredContent(otherSession).agents_files));
  assert.ok(Array.isArray(structuredContent(unscoped).agents_files));
});

test("HTTP cached workspaceId arguments preserve canonical schemas and validation", async (t) => {
  const { root, localBaseUrl, accessToken } = await httpServerFixture(t, "devspace-cached-arguments-test-");
  await writeFile(join(root, "note.txt"), "cached argument regression\n");

  const opened = await postModernMcp(localBaseUrl, accessToken, "tools/call", {
    name: "open_workspace", arguments: { path: root },
  });

  // SAFETY: The surrounding checks or construction already match this type.
  const workspaceId = (await opened.json()).result.structuredContent.workspace_id as string;
  assert.equal(isJsonString(workspaceId), true);

  for (const argumentsValue of [
    { workspaceId, path: "note.txt" },
    { workspaceId, workspace_id: workspaceId, path: "note.txt" },
    { workspace_id: workspaceId, path: "note.txt" },
  ]) {
    const response = await postModernMcp(localBaseUrl, accessToken, "tools/call", {
      name: "read", arguments: argumentsValue,
    });

    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.error, undefined, JSON.stringify(body));
    assert.notEqual(body.result?.isError, true, JSON.stringify(body));
    assert.match(JSON.stringify(body.result), /cached argument regression/);
  }

  const conflict = await postModernMcp(localBaseUrl, accessToken, "tools/call", {
    name: "read", arguments: { workspaceId, workspace_id: "different", path: "note.txt" },
  });

  assert.equal(conflict.status, 400);
  assert.equal((await conflict.json()).error.code, -32602);

  for (const workspaceId of [null, 42, {}, []]) {
    const invalid = await postModernMcp(localBaseUrl, accessToken, "tools/call", {
      name: "read", arguments: { workspaceId, path: "note.txt" },
    });

    const body = await invalid.json();
    assert.ok(body.error || body.result?.isError, JSON.stringify(body));
    assert.notEqual(invalid.status, 500);
  }

  const unauthorized = await postModernMcp(localBaseUrl, undefined, "tools/call", {
    name: "read", arguments: { workspaceId, workspace_id: "different", path: "note.txt" },
  });

  assert.equal(unauthorized.status, 401);

  const outside = await postModernMcp(localBaseUrl, accessToken, "tools/call", {
    name: "read", arguments: { workspaceId, path: "../outside.txt" },
  });

  assert.equal((await outside.json()).result.isError, true);

  const listed = await postModernMcp(localBaseUrl, accessToken, "tools/list", {});
  // SAFETY: The surrounding checks or construction already match this type.
  const tools = (await listed.json()).result.tools as Array<{ name: string; inputSchema: { properties?: JsonObject } }>;
  const read = tools.find((tool) => tool.name === "read");
  assert.ok(read?.inputSchema.properties?.workspace_id);
  assert.equal(read?.inputSchema.properties?.workspaceId, undefined);
});

test("HTTP conflicting workspace aliases preserve request IDs and notification semantics", async (t) => {
  const { localBaseUrl, accessToken } = await httpServerFixture(t, "devspace-cached-id-test-");

  for (const id of ["cached-request", 37, null, undefined]) {
    await t.test(id === undefined ? "notification" : `request ID ${JSON.stringify(id)}`, async () => {
      const response = await fetch(`${localBaseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": "read",
          "mcp-protocol-version": "2026-07-28",
        },
        body: JSON.stringify({
          jsonrpc: "2.0", ...optionalFields(id === undefined ? undefined : { id }), method: "tools/call",
          params: { name: "read", arguments: { workspaceId: "old", workspace_id: "new", path: "note.txt" } },
        }),
      });

      if (id === undefined) {
        assert.equal(response.status, 202);
        assert.equal(await response.text(), "");
      } else {
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.error.code, -32602);
        assert.equal(body.id, id);
      }
    });
  }
});

test("HTTP endpoint picks the tool surface from the OAuth client", async (t) => {
  const { localBaseUrl, issueAccessToken } = await httpServerFixture(
    t,
    "devspace-surface-http-test-",
  );

  const surfaceFor = async (clientName: string) => {
    const token = await issueAccessToken(clientName);

    const [listed, discovered] = await Promise.all([
      postModernMcp(localBaseUrl, token, "tools/list", {}),
      postModernMcp(localBaseUrl, token, "server/discover", {}),
    ]);

    // SAFETY: The surrounding checks or construction already match this type.
    const tools = (await listed.json() as { result: { tools: Array<{ name: string }> } })
      .result.tools.map((tool) => tool.name);

    // SAFETY: The surrounding checks or construction already match this type.
    const { instructions } = (await discovered.json() as { result: { instructions: string } }).result;

    return { tools, instructions };
  };

  const chatgpt = await surfaceFor("ChatGPT");
  assert.ok(chatgpt.tools.includes("apply_patch"));
  assert.ok(!chatgpt.tools.includes("edit"));
  assert.ok(!chatgpt.instructions.includes("available_agents_files"));

  const claude = await surfaceFor("Claude");
  assert.ok(claude.tools.includes("edit") && claude.tools.includes("bash"));
  assert.ok(!claude.tools.includes("apply_patch"));
  assert.ok(claude.instructions.includes("available_agents_files"));

  const unknown = await surfaceFor("Some other host");
  assert.ok(unknown.tools.includes("bash") && !unknown.tools.includes("apply_patch"));
});

test("HTTP endpoint honours an explicit tools.mode over host detection", async (t) => {
  const { localBaseUrl, issueAccessToken } = await httpServerFixture(
    t,
    "devspace-surface-override-test-",
    false,
    { tools: { mode: "claude" } },
  );

  const listed = await postModernMcp(localBaseUrl, await issueAccessToken("ChatGPT"), "tools/list", {});

  // SAFETY: The surrounding checks or construction already match this type.
  const tools = (await listed.json() as { result: { tools: Array<{ name: string }> } })
    .result.tools.map((tool) => tool.name);

  assert.ok(tools.includes("edit") && !tools.includes("apply_patch"));
});

test("HTTP endpoint serves modern MCP and stateless legacy clients", async (t) => {
  const { root, localBaseUrl, accessToken } = await httpServerFixture(
    t,
    "devspace-modern-http-test-",
  );

  const unauthenticated = await postModernMcp(
    localBaseUrl,
    undefined,
    "tools/list",
    {},
  );

  assert.equal(unauthenticated.status, 401, await unauthenticated.clone().text());

  const discovery = await postModernMcp(
    localBaseUrl,
    accessToken,
    "server/discover",
    {},
  );

  assert.equal(discovery.status, 200, await discovery.clone().text());

  // SAFETY: The surrounding checks or construction already match this type.
  const discoveryBody = await discovery.json() as {
    result?: { supportedVersions?: string[] };
  };

  assert.ok(discoveryBody.result?.supportedVersions?.includes("2026-07-28"));

  const listed = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/list",
    {},
  );

  assert.equal(listed.status, 200, await listed.clone().text());
  assert.equal(listed.headers.get("connection"), "keep-alive");
  assert.match(listed.headers.get("keep-alive") ?? "", /timeout=300/);

  // SAFETY: The surrounding checks or construction already match this type.
  const listBody = await listed.json() as {
    result?: { tools?: Array<{ name?: string }> };
  };

  assert.ok(listBody.result?.tools?.some((tool) => tool.name === "open_workspace"));

  const called = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "open_workspace",
      arguments: { path: root },
      _meta: { "openai/session": "modern-http-test" },
    },
  );

  assert.equal(called.status, 200, await called.clone().text());

  // SAFETY: The surrounding checks or construction already match this type.
  const callBody = await called.json() as {
    result?: { structuredContent?: { workspace_id?: string; agents_files?: unknown[] } };
  };

  const workspaceId = callBody.result?.structuredContent?.workspace_id;
  assert.equal(isJsonString(workspaceId), true);

  const repeated = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "open_workspace",
      arguments: { path: root },
      _meta: { "openai/session": "modern-http-test" },
    },
  );

  assert.equal(repeated.status, 200, await repeated.clone().text());

  // SAFETY: The surrounding checks or construction already match this type.
  const repeatedBody = await repeated.json() as {
    result?: { structuredContent?: { workspace_id?: string; agents_files?: unknown[] } };
  };

  assert.equal(repeatedBody.result?.structuredContent?.workspace_id, workspaceId);
  assert.equal(repeatedBody.result?.structuredContent?.agents_files, undefined);

  const legacy = await fetch(`${localBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "legacy-initialize",
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "devspace-legacy-test", version: "1.0.0" },
      },
    }),
  });

  assert.equal(legacy.status, 200, await legacy.clone().text());
  assert.equal(legacy.headers.get("mcp-session-id"), null);
  assert.match(await legacy.text(), /"protocolVersion"/);

  const legacyTools = await fetch(`${localBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "legacy-tools-list",
      method: "tools/list",
      params: {},
    }),
  });

  assert.equal(legacyTools.status, 200, await legacyTools.clone().text());
  assert.equal(legacyTools.headers.get("mcp-session-id"), null);
  assert.match(await legacyTools.text(), /"open_workspace"/);
});

test("aborting one MCP request does not poison the next stateless request", async (t) => {
  const { root, localBaseUrl, accessToken } = await httpServerFixture(
    t,
    "devspace-aborted-http-test-",
  );

  const opened = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "open_workspace",
      arguments: { path: root },
      _meta: { "openai/session": "aborted-http-test" },
    },
  );

  // SAFETY: The surrounding checks or construction already match this type.
  const openBody = await opened.json() as {
    result?: { structuredContent?: { workspace_id?: string } };
  };

  const workspaceId = openBody.result?.structuredContent?.workspace_id;
  assert.equal(isJsonString(workspaceId), true);

  const controller = new AbortController();

  const toolCall = postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "exec_command",
      arguments: {
        workspace_id: workspaceId,
        // The command holds until the test releases it, so it cannot finish before the abort.
        cmd: "node -e \"const fs=require('node:fs');fs.writeFileSync('started','');const t=setInterval(()=>{if(fs.existsSync('release')){clearInterval(t);fs.writeFileSync('finished','')}},20)\"",
        yield_time_ms: 10_000,
      },
    },
    { signal: controller.signal },
  );

  await waitForFile(join(root, "started"));
  controller.abort();
  await assert.rejects(toolCall, /abort/i);
  await writeFile(join(root, "release"), "");

  const listed = await postModernMcp(localBaseUrl, accessToken, "tools/list", {});
  assert.equal(listed.status, 200, await listed.clone().text());
  await listed.text();
  await waitForFile(join(root, "finished"));
});

test("experimental Code Mode executes over stateless HTTP MCP requests", async (t) => {
  const { root, localBaseUrl, accessToken } = await httpServerFixture(
    t,
    "devspace-codemode-http-test-",
    true,
  );

  await writeFile(join(root, "note.txt"), "through HTTP\n");

  const listed = await postModernMcp(localBaseUrl, accessToken, "tools/list", {});
  // SAFETY: The surrounding checks or construction already match this type.
  const inventory = await listed.json() as { result?: { tools?: Array<{ name: string }> } };
  assert.deepEqual(inventory.result?.tools?.map((tool) => tool.name).sort(), [
    "cancel", "execute", "open_workspace", "query", "show_changes", "wait",
  ]);

  const opened = await postModernMcp(localBaseUrl, accessToken, "tools/call", {
    name: "open_workspace",
    arguments: { path: root },
  });

  // SAFETY: The surrounding checks or construction already match this type.
  const response = await opened.json() as {
    result?: { structuredContent?: { workspace_id?: string; code_mode?: { query_signatures: string } } };
  };

  const workspaceId = response.result?.structuredContent?.workspace_id;
  assert.ok(workspaceId);
  assert.match(response.result?.structuredContent?.code_mode?.query_signatures ?? "", /tools/);

  const call = await postModernMcp(localBaseUrl, accessToken, "tools/call", {
    name: "execute",
    arguments: {
      workspace_id: workspaceId,
      code: 'return (await tools.read({ path: "note.txt" })).result.trim()',
    },
  });

  assert.equal(call.status, 200, await call.clone().text());

  // SAFETY: The surrounding checks or construction already match this type.
  const result = await call.json() as {
    result?: { structuredContent?: { status?: string; value?: string } };
  };

  assert.equal(result.result?.structuredContent?.status, "completed");
  assert.equal(result.result?.structuredContent?.value, "through HTTP");
});

test("server shutdown waits for an active MCP tool call", async (t) => {
  const { root, localBaseUrl, accessToken, running } = await httpServerFixture(
    t,
    "devspace-shutdown-test-",
  );

  const opened = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "open_workspace",
      arguments: { path: root },
      _meta: { "openai/session": "shutdown-test" },
    },
  );

  // SAFETY: The surrounding checks or construction already match this type.
  const openBody = await opened.json() as {
    result?: { structuredContent?: { workspace_id?: string } };
  };

  const workspaceId = openBody.result?.structuredContent?.workspace_id;
  assert.equal(isJsonString(workspaceId), true);

  const command = [
    "const fs=require('node:fs')",
    "fs.writeFileSync('started','')",
    "const timer=setInterval(()=>{if(fs.existsSync('release')) clearInterval(timer)},10)",
  ].join(";");

  const toolCall = postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "exec_command",
      arguments: {
        workspace_id: workspaceId,
        cmd: `node -e "${command}"`,
        yield_time_ms: 12_000,
      },
    },
  );

  await waitForFile(join(root, "started"));

  let shutdownFinished = false;

  const shutdown = running.close().then(() => {
    shutdownFinished = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(shutdownFinished, false);

  await writeFile(join(root, "release"), "");
  await toolCall;
  await shutdown;
  assert.equal(shutdownFinished, true);
});

test("invalid Host header 403 logs at debug for unknown paths and warn for known endpoints", async (t) => {
  const { localBaseUrl } = await httpServerFixture(t, "devspace-invalid-host-log-test-", false, {
    ui: { enabled: true },
    logging: { level: "debug", format: "json", requests: true },
  });

  const loggedLines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]): void => { loggedLines.push(args.map(String).join(" ")); };

  console.log = capture;
  console.warn = capture;
  console.error = capture;

  t.after(() => {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  });

  const unknownHostRes = await sendRawHttpRequest(localBaseUrl, "GET", "/wp-login.php", {
    Host: "evil.example",
  });

  assert.equal(unknownHostRes.status, 403);
  assert.deepEqual(JSON.parse(unknownHostRes.body), { error: "Invalid Host header" });

  const mcpHostRes = await sendRawHttpRequest(localBaseUrl, "GET", "/mcp", {
    Host: "evil.example",
  });

  assert.equal(mcpHostRes.status, 403);
  assert.deepEqual(JSON.parse(mcpHostRes.body), { error: "Invalid Host header" });

  const mcpSlashHostRes = await sendRawHttpRequest(localBaseUrl, "GET", "/mcp/", {
    Host: "evil.example",
  });

  assert.equal(mcpSlashHostRes.status, 403);

  const mcpUpperHostRes = await sendRawHttpRequest(localBaseUrl, "GET", "/MCP", {
    Host: "evil.example",
  });

  assert.equal(mcpUpperHostRes.status, 403);

  const csrfRes = await sendRawHttpRequest(
    localBaseUrl,
    "POST",
    "/web/login",
    {
      Host: new URL(localBaseUrl).host,
      Origin: "https://evil.example",
      "Sec-Fetch-Site": "cross-site",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    "owner_token=wrong",
  );

  assert.equal(csrfRes.status, 403);

  await new Promise((resolve) => setImmediate(resolve));

  const httpLogs = loggedLines
    .flatMap((line) => {
      try {
        // SAFETY: JSON log lines are objects.
        return [JSON.parse(line) as JsonObject];
      } catch {
        return [];
      }
    })
    .filter((entry) => entry.event === "http_request");

  const unknownHostLog = httpLogs.find((entry) => entry.path === "/wp-login.php" && entry.status === 403);
  assert.ok(unknownHostLog, "expected http_request log for /wp-login.php");
  assert.equal(unknownHostLog.level, "debug");

  const mcpHostLog = httpLogs.find((entry) => entry.path === "/mcp" && entry.status === 403);
  assert.ok(mcpHostLog, "expected http_request log for /mcp");
  assert.equal(mcpHostLog.level, "warn");

  const mcpSlashHostLog = httpLogs.find((entry) => entry.path === "/mcp/" && entry.status === 403);
  assert.ok(mcpSlashHostLog, "expected http_request log for /mcp/");
  assert.equal(mcpSlashHostLog.level, "warn");

  const mcpUpperHostLog = httpLogs.find((entry) => entry.path === "/MCP" && entry.status === 403);
  assert.ok(mcpUpperHostLog, "expected http_request log for /MCP");
  assert.equal(mcpUpperHostLog.level, "warn");

  const csrfLog = httpLogs.find((entry) => entry.path === "/web/login" && entry.status === 403);
  assert.ok(csrfLog, "expected http_request log for /web/login");
  assert.equal(csrfLog.level, "warn");
});

interface ServerFixture {
  client: Client;
  project: string;
  close: () => Promise<void>;
  activity?: WorkspaceActivityStore;
}

function schemaPropertyPaths(
  schema: WireInput,
  prefix = "",
): Array<{ key: string; path: string }> {
  if (!schema || !isObjectValue(schema)) return [];

  // SAFETY: The surrounding checks or construction already match this type.
  const record = schema as {
    properties?: JsonObject;
    items?: unknown;
    anyOf?: unknown[];
    oneOf?: unknown[];
    allOf?: unknown[];
  };

  const paths = Object.entries(record.properties ?? {}).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;

    return [{ key, path }, ...schemaPropertyPaths(child, path)];
  });

  if (record.items) paths.push(...schemaPropertyPaths(record.items, `${prefix}[]`));

  for (const variant of [record.anyOf, record.oneOf, record.allOf]) {
    for (const child of variant ?? []) {
      paths.push(...schemaPropertyPaths(child, prefix));
    }
  }

  return paths;
}

interface HttpServerFixture {
  root: string;
  localBaseUrl: string;
  accessToken: string;
  issueAccessToken: (clientName: string) => Promise<string>;
  running: ReturnType<typeof createServer>;
}

async function httpServerFixture(
  t: TestContext,
  prefix: string,
  experimentalCodeMode = false,
  extraConfig: {
    tools?: { mode: ToolSurfaceName };
    ui?: { enabled?: boolean };
    logging?: { level?: "silent" | "error" | "warn" | "info" | "debug"; format?: "json" | "pretty"; requests?: boolean };
  } = {},
): Promise<HttpServerFixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const ownerToken = "test-owner-token-that-is-long-enough";

  const config = { ...loadConfig(writeTestDevspaceConfig(join(root, ".config"), {
    server: {
      port: 1,
      publicBaseUrl: "https://example.test",
    },
    workspaces: {
      allowedRoots: [root],
      worktreeRoot: join(root, ".worktrees"),
    },
    storage: { stateDir: join(root, ".state") },
    ...extraConfig,
  })), experimentalCodeMode };

  const running = createServer(config, { incomingArtifactAdapters: [] });
  const httpServer = running.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  configureHttpServer(httpServer);

  t.after(async () => {
    await shutdownHttpServer(httpServer, running.close);
    await rm(root, { recursive: true, force: true });
  });

  const address = httpServer.address();
  assert.ok(address && isObjectValue(address));
  const localBaseUrl = `http://127.0.0.1:${address.port}`;

  const issueAccessToken = (clientName: string) => issueTestAccessToken(
    localBaseUrl,
    config.publicBaseUrl,
    ownerToken,
    clientName,
  );

  // Named as ChatGPT so HTTP tests get the Codex surface; unknown hosts get Claude tools.
  const accessToken = await issueAccessToken("ChatGPT");

  return { root, localBaseUrl, accessToken, issueAccessToken, running };
}

async function fixture(
  t: TestContext,
  options: {
    git?: boolean;
    localAgentProviders?: LocalAgentProviderAvailability[] | (() => LocalAgentProviderAvailability[]);
    subagents?: SubagentsConfig;
    surface?: ToolSurfaceName;
    uiEnabled?: boolean;
    experimentalCodeMode?: boolean;
    captureActivity?: boolean;
    processes?: Partial<ServerConfig["processes"]>;
    logging?: Partial<ServerConfig["logging"]>;
  } = {},
): Promise<ServerFixture> {
  const root = await mkdtemp(join(tmpdir(), "devspace-server-test-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const stateDir = join(root, ".state");

  await mkdir(join(project, ".devspace", "agents"), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "AGENTS.md"), "global instructions\n");
  await writeFile(join(project, "AGENTS.md"), "project instructions\n");
  await writeFile(join(project, ".devspace", "agents", "reviewer.md"), [
    "---",
    "name: reviewer",
    "description: Reviews project changes.",
    "provider: codex",
    "---",
    "Review changes.",
  ].join("\n"));

  if (options.git) {
    await writeFile(join(project, "README.md"), "hello\n");
    await git(project, ["init"]);
    await git(project, ["config", "user.email", "devspace@example.com"]);
    await git(project, ["config", "user.name", "DevSpace Test"]);
    await git(project, ["add", "."]);
    await git(project, ["commit", "-m", "Initial commit"]);
  }

  const initialProviderAvailability = isFunctionValue(options.localAgentProviders)
    ? options.localAgentProviders()
    : options.localAgentProviders ?? [];

  const loadedConfig = loadConfig(writeTestDevspaceConfig(join(root, ".config"), {
    server: { port: 1 },
    workspaces: { allowedRoots: [root], worktreeRoot: join(root, ".worktrees") },
    skills: { agentDir },
    processes: options.processes,
    logging: options.logging ?? { level: "silent" },
    subagents: {
      enabled: options.localAgentProviders !== undefined,
      instructions: "on-demand",
      providers: [],
    },
  }));

  const modeConfig: ServerConfig = {
    ...loadedConfig,
    uiEnabled: options.uiEnabled ?? loadedConfig.uiEnabled,
    experimentalCodeMode: options.experimentalCodeMode ?? false,
  };

  const config: ServerConfig = options.localAgentProviders
    ? {
        ...modeConfig,
        subagents: options.subagents ?? {
          enabled: true,
          instructions: "on-demand",
          providers: initialProviderAvailability.map((provider) => {
            if (!isLocalAgentDriverKind(provider.name)) {
              throw new Error(`Test provider instance requires explicit config: ${provider.name}`);
            }

            return { id: provider.name, driver: provider.name, enabled: true };
          }),
        },
      }
    : modeConfig;

  const resolveProviderAvailability: () => LocalAgentProviderAvailability[] =
    isFunctionValue(options.localAgentProviders)
      ? options.localAgentProviders
      : () => initialProviderAvailability;

  const resolveLocalAgentProviders = () => buildLocalAgentProviderStatuses(
    config.subagents,
    resolveProviderAvailability(),
  );

  const store = new SqliteWorkspaceStore(stateDir);

  const activity = options.captureActivity
    ? new WorkspaceActivityStore(stateDir)
    : undefined;

  const activityJournal = activity ? new WorkspaceActivityJournal(activity) : undefined;
  const workspaces = new WorkspaceRegistry(config, store);

  const server = createMcpServer(
    config,
    options.surface ?? "codex",
    workspaces,
    createReviewCheckpointManager(),
    new ProcessSessionManager({
      defaultExecYieldMs: config.processes.defaultExecYieldMs,
      defaultPollYieldMs: config.processes.defaultPollYieldMs,
      maxYieldMs: config.processes.maxYieldMs,
      codeModeMaxYieldMs: config.processes.maxScriptMs,
      completedSessionTtlMs: config.processes.completedSessionTtlMs,
    }),
    resolveLocalAgentProviders,
    [],
    undefined,
    activityJournal,
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "devspace-test-client", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);

  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    await client.close();
    await server.close();
    activity?.close();
    store.close();
  };

  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });

  return { client, project, close, ...optionalFields(activity ? { activity } : undefined) };
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await access(path);

      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  assert.fail(`Timed out waiting for ${path}`);
}

async function issueTestAccessToken(
  localBaseUrl: string,
  publicBaseUrl: string,
  ownerToken: string,
  clientName: string,
): Promise<string> {
  const redirectUri = "http://127.0.0.1/callback";
  const resource = new URL("/mcp", publicBaseUrl).href;
  const verifier = "devspace-modern-protocol-test-verifier-0123456789";
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  const registration = await fetch(`${localBaseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });

  assert.equal(registration.status, 201, await registration.clone().text());
  // SAFETY: The surrounding checks or construction already match this type.
  const client = await registration.json() as { client_id?: string };
  assert.ok(client.client_id);

  const authorization = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "devspace",
    resource,
    state: "modern-test",
  });

  const consent = await fetch(`${localBaseUrl}/authorize?${authorization}`);
  const consentHtml = await consent.text();
  assert.equal(consent.status, 200, consentHtml);
  const nonce = consentHtml.match(/name="consent_nonce" value="([^"]+)"/)?.[1];
  assert.ok(nonce);

  const approval = await fetch(`${localBaseUrl}/authorize`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: localBaseUrl,
      "sec-fetch-site": "same-origin",
    },
    body: new URLSearchParams({
      ...Object.fromEntries(authorization),
      consent_nonce: nonce,
      owner_token: ownerToken,
    }),
    redirect: "manual",
  });

  assert.equal(approval.status, 302, await approval.clone().text());
  const location = approval.headers.get("location");
  assert.ok(location);
  const code = new URL(location).searchParams.get("code");
  assert.ok(code);

  const exchange = await fetch(`${localBaseUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource,
    }),
  });

  assert.equal(exchange.status, 200, await exchange.clone().text());
  // SAFETY: The surrounding checks or construction already match this type.
  const tokens = await exchange.json() as { access_token?: string };
  assert.ok(tokens.access_token);

  return tokens.access_token;
}

function sendRawHttpRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  const url = new URL(path, baseUrl);

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    req.on("error", reject);

    if (body !== undefined) {
      req.write(body);
    }

    req.end();
  });
}

function postModernMcp(
  localBaseUrl: string,
  accessToken: string | undefined,
  method: string,
  params: JsonObject,
  options: { signal?: AbortSignal } = {},
): Promise<Response> {
  const mcpName = isJsonString(params.name)
    ? params.name
    : isJsonString(params.uri)
      ? params.uri
      : undefined;

  return fetch(`${localBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      ...optionalFields(accessToken ? { authorization: `Bearer ${accessToken}` } : undefined),
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...optionalFields(mcpName ? { "mcp-name": mcpName } : undefined),
    },
    signal: options.signal,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `modern-${method}`,
      method,
      params: {
        ...params,
        _meta: {
          ...recordValue(params._meta),
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "devspace-modern-http-test",
            version: "1.0.0",
          },
        },
      },
    }),
  });
}

function recordValue(value: WireInput): JsonObject {
  return value && isObjectValue(value) && !Array.isArray(value)
    // SAFETY: The surrounding checks or construction already match this type.
    ? unsafeNarrow<JsonObject>(value)
    : {};
}

async function callOpen(
  client: Client,
  path: string,
  conversationScopeId?: string,
): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  // SAFETY: The surrounding checks or construction already match this type.
  const params = {
    name: "open_workspace",
    arguments: { path },
    ...optionalFields(conversationScopeId ? { _meta: { "openai/session": conversationScopeId } } : undefined),
  } as Parameters<Client["callTool"]>[0];

  return client.callTool(params);
}

function structuredContent(result: Awaited<ReturnType<Client["callTool"]>>): JsonObject {
  assert.ok(result.structuredContent);

  // SAFETY: The surrounding checks or construction already match this type.
  return result.structuredContent as JsonObject;
}

function responseCard(result: Awaited<ReturnType<Client["callTool"]>>): JsonObject {
  const metadata = result._meta;
  assert.ok(metadata && isObjectValue(metadata));
  // SAFETY: The surrounding checks or construction already match this type.
  const card = (metadata as JsonObject).card;
  assert.ok(card && isObjectValue(card));

  // SAFETY: The surrounding checks or construction already match this type.
  return card as JsonObject;
}
