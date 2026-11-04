// Fork deltas on Codex subagents (see PATCHES.md "Codex subagents"), checked against dist/.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Result } from "better-result";
import { openDatabase } from "../dist/db/client.js";
import { parseSubagentsConfig } from "../dist/local-agent-config.js";
import { resolveCodexSandbox } from "../dist/local-agent-codex.js";
import { LocalAgentDaemonAlreadyRunningError, LocalAgentDaemonLock, localAgentDaemonPaths } from "../dist/local-agent-daemon-lifecycle.js";
import { agentErrorFromPayload, toAgentErrorPayload, AgentDaemonBusyError } from "../dist/local-agent-errors.js";
import { LocalAgentManager } from "../dist/local-agent-manager.js";
import { formatAgentObservation, presentAgentObservation } from "../dist/local-agent-presentation.js";
import { LocalAgentRuntimePool } from "../dist/local-agent-runtime-pool.js";
import { LocalAgentStore } from "../dist/local-agent-store.js";
import { blockedModelReason, CODEX_DEFAULT_EFFORT, CODEX_DEFAULT_MODEL } from "../dist/local-agent-targets.js";

async function tempDir(t, prefix = "devspace-subagents-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function managerFixture(t, root, providers = [{ id: "codex", driver: "codex", enabled: true }]) {
  const inputs = [];
  const runtime = {
    provider: "codex",
    async run(input, callbacks) {
      inputs.push(input);
      if (input.prompt.includes("unsandboxed")) {
        await callbacks?.onSandboxFallback?.({
          provider: "codex",
          workspaceRoot: input.workspaceRoot,
          metadata: { sandbox: "full-access", warnings: ["Codex is running WITHOUT an OS sandbox."] },
        });
      }
      return Result.ok({ provider: "codex", providerSessionId: "thread_1", finalResponse: "done", items: [] });
    },
    releaseSession: async () => undefined,
    isAlive: () => true,
    close: async () => undefined,
  };
  const driver = {
    providerInstanceId: "codex",
    provider: "codex",
    runtimePolicy: { scope: "instance" },
    capabilities: {
      sessions: { resume: true, close: false },
      turns: { interrupt: true, streaming: true },
      configuration: { modelOverride: true, effortOverride: true },
      permissions: { enforcement: "native" },
      mcp: { supported: false },
    },
    createRuntime: async () => Result.ok(runtime),
  };
  const manager = new LocalAgentManager({
    store: new LocalAgentStore(join(root, "state")),
    drivers: [driver],
    pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => [],
    allowedRoots: [root],
    subagents: { enabled: true, instructions: "on-demand", providers },
  });
  t.after(() => manager.close());
  return { manager, inputs, scope: { workspaceId: "ws_1", workspaceRoot: root } };
}

test("model policy refuses Terra and gpt below 5.6", () => {
  assert.equal(blockedModelReason("gpt-5.6-terra"), "blocked");
  for (const model of ["gpt-5.5", "gpt-5", "openai/gpt-4.1"]) assert.equal(blockedModelReason(model), "below-minimum", model);
  for (const model of ["gpt-5.6-luna", "gpt-6.1-sol", "o3", "claude-opus"]) assert.equal(blockedModelReason(model), undefined, model);
});

test("a blocked model never reaches the provider; Codex defaults fill unset settings", async (t) => {
  const root = await tempDir(t);
  const { manager, inputs, scope } = managerFixture(t, root);
  const blocked = await manager.start({ target: "codex", prompt: "go", model: "gpt-5.5", ...scope });
  assert.equal(blocked.isErr() && blocked.error.code, "MODEL_BLOCKED");

  const started = await manager.start({ target: "codex", prompt: "go", ...scope });
  assert.equal(started.isOk(), true);
  assert.equal(started.value.model, CODEX_DEFAULT_MODEL);
  assert.equal(started.value.effort, CODEX_DEFAULT_EFFORT);
  await manager.wait([started.value.id], scope, 5_000);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].model, CODEX_DEFAULT_MODEL);

  const continued = await manager.continue(started.value.id, "again", { model: "gpt-5.6-terra" }, scope);
  assert.equal(continued.isErr() && continued.error.code, "MODEL_BLOCKED");
  assert.equal(inputs.length, 1);
});

test("an unsandboxed turn is recorded and shown on every later observation", async (t) => {
  const root = await tempDir(t);
  const { manager, scope } = managerFixture(t, root);
  const started = await manager.start({ target: "codex", prompt: "unsandboxed work", ...scope });
  const [waited] = (await manager.wait([started.value.id], scope, 5_000)).value;
  assert.equal(waited.status, "completed");
  assert.equal(waited.sandbox, "full-access");
  assert.equal(waited.previouslyUnsandboxed, true);
  assert.match(formatAgentObservation(waited), /sandbox="full-access" previously-unsandboxed="true" last-unsandboxed-at="[^"]+">done<warning>Codex is running WITHOUT an OS sandbox\.<\/warning><\/agent>/);

  await manager.continue(started.value.id, "sandboxed now", {}, scope);
  await manager.wait([started.value.id], scope, 5_000);
  const observation = presentAgentObservation(manager.get(started.value.id, scope).value);
  assert.equal(observation.sandbox, undefined, "the next sandboxed turn clears the current sandbox kind");
  assert.equal(observation.previouslyUnsandboxed, true, "the exposure flag is sticky");
});

test("Codex sandbox resolution: full-access mode, probe, fallback and confinement", async (t) => {
  const root = await tempDir(t);
  const worktreeRoot = join(root, "worktrees");
  await mkdir(join(worktreeRoot, "wt"), { recursive: true });
  const denied = async () => ({ outcome: "denied", code: 1, stderr: "unshare: write failed: Operation not permitted" });
  const write = { workspaceRoot: join(worktreeRoot, "wt"), writeMode: "allowed" };
  const outcome = async (input, options) => {
    try {
      const resolved = await resolveCodexSandbox(input, options);
      return `${resolved.sandbox}${resolved.metadata ? `/${resolved.metadata.sandbox}` : ""}`;
    } catch (error) {
      return `${error.code}/${error.stage}/fallback=${error.fallbackAvailable}/retryable=${error.retryable}`;
    }
  };

  assert.equal(await outcome(write, { mode: "full-access" }), "danger-full-access/full-access");
  assert.equal(await outcome(write, { probe: async () => ({ outcome: "ok" }) }), "workspace-write");
  if (process.platform !== "linux") return;
  assert.equal(await outcome(write, { probe: denied }), "SANDBOX_UNAVAILABLE/probe/fallback=true/retryable=false");
  assert.equal(await outcome(write, { probe: async () => ({ outcome: "indeterminate", reason: "timeout" }) }), "SANDBOX_UNAVAILABLE/probe/fallback=false/retryable=true");
  assert.equal(await outcome(write, { probe: denied, fallback: "worktree-embedded", worktreeRoot }), "danger-full-access/worktree-embedded");
  assert.equal(await outcome({ ...write, writeMode: "read_only" }, { probe: denied, fallback: "worktree-embedded", worktreeRoot }), "SANDBOX_UNAVAILABLE/policy/fallback=false/retryable=false");
  assert.equal(await outcome({ ...write, workspaceRoot: root }, { probe: denied, fallback: "worktree-embedded", worktreeRoot }), "SANDBOX_UNAVAILABLE/worktree-confinement/fallback=false/retryable=false");
});

test("sandbox settings are codex-only config", () => {
  const parsed = parseSubagentsConfig({
    enabled: true,
    sandboxFallback: "worktree-embedded",
    providers: [{ id: "codex", enabled: true, sandboxMode: "full-access" }],
  });
  assert.equal(parsed.sandboxFallback, "worktree-embedded");
  assert.equal(parsed.providers[0].sandboxMode, "full-access");
  assert.throws(() => parseSubagentsConfig({ enabled: true, providers: [{ id: "claude", enabled: true, sandboxMode: "full-access" }] }), /codex providers only/);
});

test("a fork r22 database (sandbox migrations recorded as 7 and 8) opens and keeps its audit columns", async (t) => {
  const stateDir = await tempDir(t);
  const fresh = openDatabase(join(stateDir, "fresh"));
  fresh.sqlite.close();

  // Rebuild the r22 history: upstream migrations 1-6 plus the fork's 7 and 8.
  const legacyDir = join(stateDir, "legacy");
  await mkdir(legacyDir);
  const sqlite = new DatabaseSync(join(legacyDir, "devspace.sqlite"));
  sqlite.exec(`
    create table devspace_schema_migrations (version integer primary key, name text not null, applied_at text not null);
    create table local_agent_sessions (id text primary key, workspace_id text, workspace_root text not null, profile_name text not null,
      provider text not null, model text, effort text, provider_session_id text, status text not null, latest_response text,
      error text, error_code text, error_retryable text, metadata_json text, error_backend text, error_stage text, error_detail text,
      error_fallback_available text, previously_unsandboxed text, last_unsandboxed_at text, created_at text not null, updated_at text not null);
    create table workspace_sessions (id text primary key, root text not null, status text not null default 'active', mode text not null default 'checkout',
      source_root text, base_ref text, base_sha text, managed text not null default 'false', created_at text not null, last_used_at text not null);
    create table loaded_agent_files (workspace_session_id text not null, path text not null, content_hash text not null, content text not null,
      loaded_at text not null, last_seen_at text not null, primary key (workspace_session_id, path));
    create table workspace_conversation_bindings (conversation_scope_id text not null, workspace_session_id text not null, root text not null,
      created_at text not null, last_used_at text not null);
    insert into local_agent_sessions values ('agt_1', 'ws', '/tmp', 'codex', 'codex', 'gpt-5.6-luna', 'max', null, 'idle', 'ok', null, null, null,
      '{"sandbox":"full-access","warnings":["w"]}', null, null, null, null, 'true', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
  `);
  const names = ["workspace-state", "oauth-state", "local-agent-sessions", "workspace-conversation-bindings", "local-agent-structured-errors", "local-agent-effort-rename", "local-agent-sandbox-metadata", "local-agent-sandbox-exposure"];
  for (const [index, name] of names.entries()) {
    sqlite.prepare("insert into devspace_schema_migrations values (?, ?, ?)").run(index + 1, name, "2026-10-01T00:00:00.000Z");
  }
  sqlite.close();

  const store = new LocalAgentStore(legacyDir);
  t.after(() => store.close());
  const record = store.getById("agt_1");
  assert.equal(record.previouslyUnsandboxed, true);
  assert.equal(record.sandbox.sandbox, "full-access");
  assert.equal(record.driver, "codex");
  const history = new DatabaseSync(join(legacyDir, "devspace.sqlite"), { readOnly: true });
  const versions = history.prepare("select version from devspace_schema_migrations order by version").all().map((row) => row.version);
  history.close();
  assert.deepEqual(versions, [...Array.from({ length: 15 }, (_, index) => index + 1), 1007, 1008]);
});

test("daemon ownership is a crash-released SQLite lock; DAEMON_BUSY round-trips", async (t) => {
  const stateDir = await tempDir(t);
  const paths = localAgentDaemonPaths(stateDir);
  const owner = new LocalAgentDaemonLock(paths);
  owner.acquire();
  assert.throws(() => new LocalAgentDaemonLock(paths).acquire(), (error) => error instanceof LocalAgentDaemonAlreadyRunningError);
  owner.release();
  const next = new LocalAgentDaemonLock(paths);
  next.acquire();
  next.release();

  const busy = new AgentDaemonBusyError({ code: "DAEMON_BUSY", operation: "daemon.stop", retryable: true, activeTurns: 2, message: "busy" });
  const decoded = agentErrorFromPayload(toAgentErrorPayload(busy));
  assert.equal(decoded.code, "DAEMON_BUSY");
  assert.equal(decoded.activeTurns, 2);
});
