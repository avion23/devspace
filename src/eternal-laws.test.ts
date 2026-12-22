/**
 * Executable eternal laws of the CQRS Code Mode design. Each test states an invariant that must
 * hold for every future change, and checks it against the real modules rather than a model of them.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";
import { loadConfig, type ServerConfig } from "./config.js";
import {
  canonicalHandleKey,
  formatAgentHandle,
  formatExecutionHandle,
  formatProcessHandle,
  formatWorkflowHandle,
  JOB_KINDS,
  normalizeAgentId,
  parseJobHandle,
  validateCustomAgentRequestId,
  type JobKind,
} from "./core/handles.js";
import { budgetTextOutput, decodeUtf8FromOffset, truncateChars } from "./core/output-budget.js";
import {
  fsmReplay,
  fsmStart,
  fsmStep,
  fsmStepOrStay,
  InvalidTransitionError,
  type TransitionTable,
} from "./fsm.js";
import { git } from "./git.js";
import type { JsonObject, WireInput } from "./json-value.js";
import { codeModeServerInstructions, codeModeWorkspaceGuidance } from "./mcp-surface.js";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";
import { registerCqrsTools } from "./mcp/cqrs-tools.js";
import { PROCESS_SESSION_TRANSITIONS, ProcessSessionManager, type ProcessSessionEvent } from "./process-sessions.js";
import { registerReadPlaneTools } from "./read-plane/register.js";
import { AgentBridge } from "./runtime/agent-bridge.js";
import {
  CODE_MODE_MANAGER_TRANSITIONS,
  CodeModeExecutions,
  EXECUTION_TRANSITIONS,
} from "./runtime/code-mode-executions.js";
import { CodeModeRegistry } from "./runtime/code-registry.js";
import { JobCoordinator } from "./runtime/job-coordinator.js";
import { QueryRunner } from "./runtime/query-runner.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import { logToolCall } from "./tool-surfaces/shared.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { registerWritePlaneTools } from "./write-plane/register.js";

// --- Law 1: the architecture is a one-way DAG --------------------------------------------------

const SRC_DIR = fileURLToPath(new URL(".", import.meta.url));

/** core -> (runtime | read-plane | write-plane) -> mcp. A module may import its own layer or a lower rank only. */
const LAYER_RANK = new Map([
  ["core", 0],
  ["runtime", 1],
  ["read-plane", 1],
  ["write-plane", 1],
  ["mcp", 2],
]);

/** Root-level modules that belong to the runtime layer's dependency graph. */
const RUNTIME_ROOT_MODULES = ["process-sessions.ts"];

/** Host edges: only the composition root may know them. */
const EDGE_MODULES = ["mcp-surface.ts", "server.ts"];

/** The only non-layer modules `core` may depend on at run time; type-only imports are unrestricted. */
const CORE_VALUE_DEPENDENCIES = ["json-value.ts", "local-agent-id.ts", "zod/v4"];

interface ModuleImport {
  specifier: string;
  typeOnly: boolean;
}

function productionSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(dir, entry.name);

    if (entry.isDirectory()) return productionSources(entryPath);

    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [entryPath] : [];
  });
}

function isTypeOnlyClause(typeKeyword: string | undefined, clause: string): boolean {
  if (typeKeyword) return true;

  const named = /^\{([\s\S]*)\}$/.exec(clause.trim());

  if (!named) return false;

  const members = named[1]!.split(",").map((member) => member.trim()).filter(Boolean);

  return members.length > 0 && members.every((member) => member.startsWith("type "));
}

function importsOf(file: string): ModuleImport[] {
  const source = readFileSync(file, "utf8");
  const found: ModuleImport[] = [];

  for (const match of source.matchAll(/^\s*(?:import|export)\s+(type\s+)?([^;"']*?)\s+from\s+["']([^"']+)["']/gm)) {
    found.push({ specifier: match[3]!, typeOnly: isTypeOnlyClause(match[1], match[2]!) });
  }

  for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
    found.push({ specifier: match[1]!, typeOnly: false });
  }

  for (const match of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
    found.push({ specifier: match[1]!, typeOnly: false });
  }

  return found;
}

/** Module identity relative to `src/` for relative imports (`core/handles.ts`), or the package specifier. */
function moduleId(fromFile: string, specifier: string): string {
  if (!specifier.startsWith(".")) return specifier;

  return relative(SRC_DIR, resolve(dirname(fromFile), specifier)).split(sep).join("/").replace(/\.js$/, ".ts");
}

function layerOf(id: string): string | undefined {
  const layer = id.split("/")[0]!;

  return id.includes("/") && LAYER_RANK.has(layer) ? layer : undefined;
}

const LAYERED_FILES = [...LAYER_RANK.keys()].flatMap((layer) => productionSources(join(SRC_DIR, layer)));

test("law: layers form the one-way DAG core -> runtime | read-plane | write-plane -> mcp", () => {
  const violations: string[] = [];
  const importingLayers = new Set<string>();

  for (const file of LAYERED_FILES) {
    const fromId = moduleId(file, `./${file.slice(dirname(file).length + 1)}`);
    const fromLayer = layerOf(fromId)!;

    for (const { specifier } of importsOf(file)) {
      const targetId = moduleId(file, specifier);
      const targetLayer = layerOf(targetId);

      if (EDGE_MODULES.includes(targetId)) violations.push(`${fromId} imports host edge ${targetId}`);

      if (targetLayer === undefined || targetLayer === fromLayer) continue;

      importingLayers.add(fromLayer);

      // Type-only imports count too: a type dependency upward is still a dependency upward.
      if (LAYER_RANK.get(targetLayer)! >= LAYER_RANK.get(fromLayer)!) {
        violations.push(`${fromId} (${fromLayer}) imports ${targetId} (${targetLayer})`);
      }
    }
  }

  assert.deepEqual(violations, []);
  // Guard against a vacuous pass: every non-core layer really was scanned and found importing downward.
  assert.deepEqual([...importingLayers].sort(), ["mcp", "read-plane", "runtime", "write-plane"]);
  assert.ok(LAYERED_FILES.length >= 15, `expected the layer scan to cover the tree, found ${LAYERED_FILES.length} files`);
});

test("law: core never imports runtime, read-plane, write-plane or mcp, and planes never import each other", () => {
  const forbidden = new Map([
    ["core", ["runtime", "read-plane", "write-plane", "mcp"]],
    ["read-plane", ["write-plane", "runtime", "mcp"]],
    ["write-plane", ["read-plane", "runtime", "mcp"]],
    ["runtime", ["read-plane", "write-plane", "mcp"]],
  ]);

  for (const file of LAYERED_FILES) {
    const fromLayer = layerOf(relative(SRC_DIR, file).split(sep).join("/"))!;

    for (const { specifier } of importsOf(file)) {
      const targetLayer = layerOf(moduleId(file, specifier));

      assert.ok(
        targetLayer === undefined || !(forbidden.get(fromLayer) ?? []).includes(targetLayer),
        `${relative(SRC_DIR, file)} must not import ${specifier}`,
      );
    }
  }
});

test("law: core stays a leaf — its run-time dependencies outside core are a fixed allowlist", () => {
  const valueDependencies = new Set<string>();

  for (const file of productionSources(join(SRC_DIR, "core"))) {
    for (const { specifier, typeOnly } of importsOf(file)) {
      const targetId = moduleId(file, specifier);

      if (!typeOnly && layerOf(targetId) !== "core") valueDependencies.add(targetId);
    }
  }

  assert.deepEqual([...valueDependencies].sort(), [...CORE_VALUE_DEPENDENCIES].sort());
});

test("law: no layer reaches back into itself through a root-level module", () => {
  // A root-level module sits below every layer but core. If one imported runtime, a plane or mcp,
  // a layer importing it would depend upward through it — the inversion the layer ranks forbid.
  const rootModules = new Set<string>();
  const pending = LAYERED_FILES.map((file) => file);
  const seen = new Set<string>();
  const violations: string[] = [];

  while (pending.length > 0) {
    const file = pending.pop()!;

    if (seen.has(file)) continue;

    seen.add(file);

    const fromId = relative(SRC_DIR, file).split(sep).join("/");
    const fromRoot = layerOf(fromId) === undefined;

    for (const { specifier } of importsOf(file)) {
      if (!specifier.startsWith(".")) continue;

      const targetId = moduleId(file, specifier);
      const targetLayer = layerOf(targetId);

      if (fromRoot && targetLayer !== undefined && targetLayer !== "core") {
        violations.push(`${fromId} is imported by a layer but imports ${targetId} (${targetLayer})`);
      }

      // Follow root-level TypeScript modules only; layers are covered by the rank law above.
      if (targetLayer === undefined && targetId.endsWith(".ts") && !targetId.includes("/")) {
        rootModules.add(targetId);
        pending.push(join(SRC_DIR, targetId));
      }
    }
  }

  assert.deepEqual(violations, []);
  assert.ok(rootModules.has("process-sessions.ts") && rootModules.has("json-value.ts"), "the scan followed root-level modules");
  assert.ok(!rootModules.has("code-mode-executions.ts"), "script executions live in the runtime layer");
});

test("law: the module graph of the Code Mode layers has no import cycle", () => {
  const nodes = new Map<string, string>();

  for (const file of [...LAYERED_FILES, ...RUNTIME_ROOT_MODULES.map((name) => join(SRC_DIR, name))]) {
    nodes.set(relative(SRC_DIR, file).split(sep).join("/"), file);
  }

  const state = new Map<string, "visiting" | "done">();

  const visit = (id: string, trail: readonly string[]): void => {
    if (state.get(id) === "done") return;

    assert.notEqual(state.get(id), "visiting", `import cycle: ${[...trail, id].join(" -> ")}`);
    state.set(id, "visiting");

    for (const { specifier } of importsOf(nodes.get(id)!)) {
      const targetId = moduleId(nodes.get(id)!, specifier);

      if (nodes.has(targetId)) visit(targetId, [...trail, id]);
    }

    state.set(id, "done");
  };

  for (const id of nodes.keys()) visit(id, []);

  assert.equal(state.size, nodes.size);
});

// --- Law 2: the query plane is read-only -------------------------------------------------------

const READ_PLANE_TOOLS = [
  "agent_events", "agent_list", "agent_show", "agent_targets",
  "git_read", "job_list", "job_log", "job_status", "list", "search",
];

const WRITE_PLANE_TOOLS = ["agent_continue", "agent_run", "agent_stop", "workflow_cancel", "workflow_run"];

interface PlaneFixture {
  config: ServerConfig;
  repoDir: string;
  workspaceId: string;
  registry: CodeModeRegistry;
  executions: CodeModeExecutions;
  queries: QueryRunner;
  jobs: JobCoordinator;
  workspaces: WorkspaceRegistry;
  daemonClientRequests: () => number;
}

async function planeFixture(t: test.TestContext, subagentsEnabled: boolean): Promise<PlaneFixture> {
  const baseDir = await mkdtemp(join(tmpdir(), "devspace-laws-"));
  const repoDir = join(baseDir, "repo");

  await mkdir(repoDir, { recursive: true });

  const config = loadConfig(writeTestDevspaceConfig(join(baseDir, "config"), {
    storage: { stateDir: join(baseDir, "state") },
    workspaces: { allowedRoots: [repoDir] },
    subagents: { enabled: subagentsEnabled, instructions: "on-demand", providers: [], sandboxFallback: "fail" },
  }));

  const workspaces = new WorkspaceRegistry(config);
  const { workspace } = await workspaces.openWorkspace({ path: repoDir });
  const processes = new ProcessSessionManager({ logDir: join(baseDir, "logs") });
  const executions = new CodeModeExecutions(processes);
  let daemonClientRequests = 0;

  const agents = new AgentBridge({
    config,
    resolveProviders: () => [],
    clientFactory: () => {
      daemonClientRequests += 1;

      throw new Error("The agent daemon client must not be created by read-only inspection.");
    },
  });

  const jobs = new JobCoordinator({ executions, processes, agents });
  const registry = new CodeModeRegistry();

  registerReadPlaneTools({ target: registry.registrationTarget, workspaces, jobs, agents });
  registerWritePlaneTools({ target: registry.registrationTarget, workspaces, agents });

  t.after(async () => {
    await executions.shutdown();
    await processes.shutdown();
    await rm(baseDir, { recursive: true, force: true });
  });

  return {
    config,
    repoDir,
    workspaceId: workspace.id,
    registry,
    executions,
    queries: new QueryRunner(),
    jobs,
    workspaces,
    daemonClientRequests: () => daemonClientRequests,
  };
}

/** Content-addressed snapshot of every file, symlink and directory under `root`, `.git` included. */
function treeFingerprint(root: string): string[] {
  const lines: string[] = [];

  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const entryPath = join(dir, name);
      const info = lstatSync(entryPath);
      const relPath = relative(root, entryPath);

      if (info.isSymbolicLink()) {
        lines.push(`link ${relPath} -> ${readlinkSync(entryPath)}`);
      } else if (info.isDirectory()) {
        lines.push(`dir  ${relPath}`);
        walk(entryPath);
      } else {
        lines.push(`file ${relPath} ${createHash("sha256").update(readFileSync(entryPath)).digest("hex")}`);
      }
    }
  };

  walk(root);

  return lines;
}

test("law: readOnlyHint partitions tools into disjoint planes, and query can reach only the read-only one", async (t) => {
  const { registry } = await planeFixture(t, true);
  const queryNames = registry.queryTools("ws").map((tool) => tool.name).sort();
  const executeNames = registry.executeTools("ws").map((tool) => tool.name).sort();

  assert.deepEqual(queryNames, READ_PLANE_TOOLS);
  assert.deepEqual(executeNames, [...READ_PLANE_TOOLS, ...WRITE_PLANE_TOOLS].sort());

  const querySignatures = registry.querySignatures();
  const executeOnlySignatures = registry.executeOnlySignatures();

  for (const name of READ_PLANE_TOOLS) {
    assert.match(querySignatures, new RegExp(`\\b${name}\\(args:`), `${name} is declared for query`);
    assert.doesNotMatch(executeOnlySignatures, new RegExp(`\\b${name}\\(args:`), `${name} is declared once`);
  }

  for (const name of WRITE_PLANE_TOOLS) {
    assert.match(executeOnlySignatures, new RegExp(`\\b${name}\\(args:`), `${name} is declared for execute`);
    assert.doesNotMatch(querySignatures, new RegExp(`\\b${name}\\(args:`), `${name} never reaches query`);
  }

  // A tool with no annotation, or an explicit false, is mutating by default: it can never leak into query.
  const strict = new CodeModeRegistry();
  const handler = async () => ({ content: [], structuredContent: {} });
  const definition = { description: "x", inputSchema: { workspace_id: z.string() }, outputSchema: {} };

  strict.registrationTarget.registerTool("unannotated", definition, handler);
  strict.registrationTarget.registerTool("explicit_write", { ...definition, annotations: { readOnlyHint: false } }, handler);

  assert.deepEqual(strict.queryTools("ws"), []);
  assert.throws(
    () => strict.registrationTarget.registerTool("unannotated", { ...definition, annotations: { readOnlyHint: true } }, handler),
    /already registered/,
    "a later registration can never silently replace a tool or move it between planes",
  );
  assert.throws(
    () => strict.registrationTarget.registerTool("unbound", { description: "x", inputSchema: {}, outputSchema: {} }, handler),
    /workspace_id/,
    "every Code Mode tool is workspace-scoped",
  );
});

test("law: without subagents the planes expose no agent or workflow tool at all", async (t) => {
  const { registry } = await planeFixture(t, false);

  assert.deepEqual(
    registry.executeTools("ws").map((tool) => tool.name).sort(),
    ["git_read", "job_list", "job_log", "job_status", "list", "search"],
  );
  assert.equal(registry.executeOnlySignatures(), "");

  const querySignaturesWithoutJobKind = registry
    .querySignatures()
    .replaceAll('kind: "execution" | "agent" | "workflow" | "process"', "");

  assert.doesNotMatch(querySignaturesWithoutJobKind, /include_agents|subagent|workflow|agt_|wfl_/i);
});

test("law: running every read-only tool leaves the workspace byte-identical and never starts the agent daemon", async (t) => {
  const fixture = await planeFixture(t, true);
  const { repoDir, registry, queries, workspaceId } = fixture;

  await git(repoDir, ["init", "-q", "-b", "main"]);
  await git(repoDir, ["config", "user.email", "laws@example.com"]);
  await git(repoDir, ["config", "user.name", "Laws"]);
  await mkdir(join(repoDir, "src"));
  await writeFile(join(repoDir, "src", "a.ts"), "export const needle = 1;\n");
  await writeFile(join(repoDir, "README.md"), "needle\n");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-q", "-m", "initial"]);
  await writeFile(join(repoDir, "src", "a.ts"), "export const needle = 2;\n");
  await writeFile(join(repoDir, "staged.txt"), "needle staged\n");
  await git(repoDir, ["add", "staged.txt"]);

  if (process.platform !== "win32") await symlink(join(repoDir, "src"), join(repoDir, "alias"));

  const before = treeFingerprint(repoDir);

  const script = `
    const calls = {
      list: tools.list({ max_depth: 5, include_hidden: true }),
      listSub: tools.list({ path: "src", max_entries: 1 }),
      search: tools.search({ pattern: "needle" }),
      searchLiteral: tools.search({ pattern: "needle", literal: true, case_sensitive: false, glob: "*.ts", path: "src" }),
      status: tools.git_read({ op: "status" }),
      diff: tools.git_read({ op: "diff" }),
      staged: tools.git_read({ op: "diff", staged: true, stat_only: true }),
      log: tools.git_read({ op: "log", limit: 5, stat_only: true }),
      branch: tools.git_read({ op: "branch" }),
      show: tools.git_read({ op: "show", ref: "HEAD" }),
      worktrees: tools.git_read({ op: "worktree_list" }),
      jobs: tools.job_list({}),
      targets: tools.agent_targets({}),
    };
    const settled = await Promise.allSettled(Object.values(calls));
    return Object.fromEntries(Object.keys(calls).map((name, index) => [name, settled[index].status]));
  `;

  const result = await queries.run(registry, workspaceId, script, { callerId: "laws" });

  assert.equal(result.status, "completed", result.error);

  // SAFETY: the script above returns a flat record of settle statuses.
  const statuses = result.result as Record<string, string>;

  assert.deepEqual([...new Set(Object.values(statuses))], ["fulfilled"], JSON.stringify(statuses));
  assert.equal(Object.keys(statuses).length, 13);
  assert.deepEqual(treeFingerprint(repoDir), before, "read-only tools must not change a single byte, including .git");
  assert.equal(fixture.daemonClientRequests(), 0, "lazy AgentBridge: inspection never creates the daemon client");

  // The mutating plane is not merely hidden from query: it is absent from the sandbox.
  const blocked = await queries.run(
    registry,
    workspaceId,
    'return await tools.agent_run({ target: "reviewer", prompt: "x" });',
    { callerId: "laws" },
  );

  assert.equal(blocked.status, "failed");
  assert.equal(fixture.daemonClientRequests(), 0, "a blocked mutating call never reaches the write port");
});

test("law: only query and wait are approval-free at the MCP edge", async (t) => {
  const { config, registry, executions, queries, jobs, workspaces } = await planeFixture(t, true);
  const readOnlyHints = new Map<string, boolean>();

  const target: McpRegistrationTarget = {
    // SAFETY: registerCqrsTools calls registerTool(name, definition, handler); only the definition is inspected.
    registerTool: unsafeNarrow<McpRegistrationTarget["registerTool"]>((name: string, definition: JsonObject) => {
      // SAFETY: every CQRS tool definition carries an annotations object.
      readOnlyHints.set(name, (definition.annotations as { readOnlyHint: boolean }).readOnlyHint);

      return undefined;
    }),
    // SAFETY: no resources are registered by registerCqrsTools.
    registerResource: unsafeNarrow<McpRegistrationTarget["registerResource"]>(() => undefined),
  };

  registerCqrsTools({ target, config, workspaces, registry, executions, queries, jobs });

  assert.deepEqual(Object.fromEntries(readOnlyHints), { query: true, execute: false, wait: true, cancel: false });
});

// --- Law 3: job handles round-trip and never collide -------------------------------------------

const HANDLE_SAMPLES: Readonly<Record<JobKind, readonly string[]>> = {
  execution: ["a", "exec_x", "0d9f3c1e-7a2b-4c55-9e10-3f6b1a2c4d5e", "proc_1", "agent:x", "wfl_1"].map(formatExecutionHandle),
  process: [1, 2, 17, 4096, Number.MAX_SAFE_INTEGER].map(formatProcessHandle),
  agent: ["agt_1", "agt_mock1234", "reviewer", "my.agent-1", "a:b", "A_9"].map(formatAgentHandle),
  workflow: ["wfl_1", "wfl_abc-def", "wf_1", "wf_runtime"].map(formatWorkflowHandle),
};

test("law: every job kind formats to a handle that parses back to the same kind and identity", () => {
  assert.deepEqual(Object.keys(HANDLE_SAMPLES).sort(), [...JOB_KINDS].sort(), "every job kind has a formatter");

  for (const kind of JOB_KINDS) {
    for (const handle of HANDLE_SAMPLES[kind]) {
      const parsed = parseJobHandle(handle);

      assert.equal(parsed.kind, kind, handle);
      assert.equal(parsed.id, handle, "the parsed id is the handle itself");
    }
  }

  // Formatting is idempotent, so a handle can be passed back through any API that formats.
  for (const handle of HANDLE_SAMPLES.execution) assert.equal(formatExecutionHandle(handle), handle);

  for (const handle of HANDLE_SAMPLES.workflow) assert.equal(formatWorkflowHandle(handle), handle);

  for (const sessionId of [1, 99, Number.MAX_SAFE_INTEGER]) {
    const parsed = parseJobHandle(formatProcessHandle(sessionId));

    assert.equal(parsed.kind === "process" ? parsed.sessionId : undefined, sessionId);
  }

  for (const agentId of ["agt_1", "reviewer", "a:b"]) {
    const handle = formatAgentHandle(agentId);
    const parsed = parseJobHandle(handle);

    assert.equal(parsed.kind === "agent" ? parsed.rawId : undefined, agentId);
    assert.equal(normalizeAgentId(handle), agentId, "handle and bare id resolve to the same agent");
    assert.equal(normalizeAgentId(agentId), agentId);
  }
});

test("law: handle namespaces are disjoint — no string belongs to two job kinds", () => {
  const owners = new Map<string, JobKind>();

  for (const kind of JOB_KINDS) {
    for (const handle of HANDLE_SAMPLES[kind]) {
      const key = canonicalHandleKey(parseJobHandle(handle));

      assert.ok(!owners.has(key) || owners.get(key) === kind, `${handle} collides across kinds`);
      owners.set(key, kind);
      assert.ok(key.startsWith(`${kind}:`), "canonical keys are namespaced by kind");
    }
  }

  // A caller-chosen request id can never impersonate another namespace...
  for (const hostile of ["exec_1", "proc_1", "wfl_1", "wf_1", "agent:x"]) {
    assert.throws(() => validateCustomAgentRequestId(hostile), /reserved prefix/, hostile);
  }

  // ...so every id that validation accepts formats to a handle that is an agent and nothing else.
  for (const accepted of ["reviewer", "executor", "process-1", "workflow.2", "x", "a".repeat(128)]) {
    assert.equal(parseJobHandle(formatAgentHandle(validateCustomAgentRequestId(accepted))).kind, "agent");
  }

  for (const malformed of ["", "exec_", "proc_", "proc_0", "proc_01", "proc_1.5", "proc_-1", "wfl_", "wf_", "agt_", "agent:", "agent:agt_1", "job_1", "1"]) {
    assert.throws(() => parseJobHandle(malformed), Error, `"${malformed}" must not parse`);
  }
});

// --- Law 4: truncation never corrupts UTF-8 ----------------------------------------------------

/** Deterministic PRNG (mulberry32): the law is checked on the same inputs on every run. */
function prng(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;

    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** One-, two-, three- and four-byte UTF-8 characters, plus line breaks. */
const ALPHABET = ["a", "Z", " ", "\n", "\n", "é", "ß", "€", "漢", "😀", "🚀", "𝄞", "error: x", "\r\n"];

function randomText(random: () => number, pieces: number): string {
  let text = "";

  for (let index = 0; index < pieces; index++) text += ALPHABET[Math.floor(random() * ALPHABET.length)]!;

  return text;
}

function isWellFormedUtf16(text: string): boolean {
  return Buffer.from(text, "utf8").toString("utf8") === text;
}

test("law: budgetTextOutput never exceeds maxBytes, never splits a character, and reports truncation exactly", () => {
  const random = prng(0xc0ffee);

  for (let round = 0; round < 400; round++) {
    const text = randomText(random, 1 + Math.floor(random() * 400));
    const maxBytes = Math.floor(random() * 600);
    const tailLines = Math.floor(random() * 12);
    const totalBytes = Buffer.byteLength(text, "utf8");
    const budgeted = budgetTextOutput(text, { maxBytes, tailLines });
    const context = `round ${round}: maxBytes=${maxBytes} tailLines=${tailLines} totalBytes=${totalBytes}`;

    assert.ok(Buffer.byteLength(budgeted.text, "utf8") <= maxBytes || !budgeted.truncated, context);
    assert.equal(budgeted.totalBytes, totalBytes, context);
    assert.equal(budgeted.truncated, totalBytes > maxBytes, context);
    assert.equal(budgeted.text.includes("\ufffd"), false, context);
    assert.ok(isWellFormedUtf16(budgeted.text), context);

    if (!budgeted.truncated) assert.equal(budgeted.text, text, context);
  }

  assert.throws(() => budgetTextOutput("x", { maxBytes: -1 }), RangeError);
  assert.throws(() => budgetTextOutput("x", { maxBytes: Number.NaN }), RangeError);
  assert.throws(() => budgetTextOutput("x", { tailLines: Number.POSITIVE_INFINITY }), RangeError);
});

test("law: decoding any byte window of a UTF-8 stream yields a clean substring of it", () => {
  const random = prng(0xbadc0de);

  for (let round = 0; round < 60; round++) {
    const text = randomText(random, 40);
    const bytes = Buffer.from(text, "utf8");

    for (let probe = 0; probe < 40; probe++) {
      const start = Math.floor(random() * bytes.length);
      const end = start + Math.floor(random() * (bytes.length - start + 1));
      const decoded = decodeUtf8FromOffset(bytes.subarray(start, end), start);

      assert.equal(decoded.includes("\ufffd"), false, `window [${start}, ${end})`);
      assert.ok(text.includes(decoded), `window [${start}, ${end}) decodes to a substring`);
      // At most three bytes are dropped at each edge: one partial character per side.
      assert.ok(end - start - Buffer.byteLength(decoded, "utf8") <= 6, `window [${start}, ${end}) keeps all whole characters`);
    }

    assert.equal(decodeUtf8FromOffset(bytes, 0), text, "a whole stream decodes unchanged");
  }
});

test("law: truncateChars never leaves an unpaired surrogate", () => {
  const random = prng(0x5eed);

  for (let round = 0; round < 300; round++) {
    const text = randomText(random, 30);
    const maxChars = Math.floor(random() * (text.length + 2));
    const cut = truncateChars(text, maxChars);

    assert.ok(cut.length <= maxChars);
    assert.ok(text.startsWith(cut));
    assert.ok(isWellFormedUtf16(cut), `maxChars=${maxChars}`);
    assert.ok(maxChars - cut.length <= 1 || text.length < maxChars, "at most one code unit is given up");
  }
});

// --- Law 5: guidance steers a remote host to the cheapest correct tool --------------------------

test("law: model-facing guidance defaults to query, batches mutations into one execute, and waits instead of polling", async (t) => {
  const withAgents = await planeFixture(t, true);
  const withoutAgents = await planeFixture(t, false);
  const maxSeconds = `${Math.round(withAgents.config.processes.maxYieldMs / 1_000)}s`;
  const defaultSeconds = `${Math.round(withAgents.config.processes.defaultExecYieldMs / 1_000)}s`;

  for (const fixture of [withAgents, withoutAgents]) {
    const instructions = codeModeServerInstructions(fixture.config);

    const guidance = codeModeWorkspaceGuidance(fixture.config, {
      query: fixture.registry.querySignatures(),
      executeOnly: fixture.registry.executeOnlySignatures(),
    });

    for (const text of [instructions, guidance]) {
      // 1. query comes first and is the stated default for inspection, with no approval.
      assert.ok(text.indexOf("query") < text.indexOf("execute"), "query is introduced before execute");
      assert.match(text, /query[^.]*read-only[^.]*never needs approval/);
      assert.match(text, /Promise\.all/);
      // 2. mutations are batched into one execute script.
      assert.match(text, /execute[^.]*may need approval on every call[^.]*(single script|one script)/);
      // 3. wait replaces polling, and long jobs are not polled within a turn.
      assert.match(text, /wait\(\{ ids, mode \}\)/);
      assert.match(text, /instead of (polling|looping)/);
      assert.match(text, /wait once or twice/);
      // The stated time budget is the configured one, in seconds.
      assert.ok(text.includes(maxSeconds) && text.includes(defaultSeconds), "hold windows come from configuration");
    }
  }

  const agentText = codeModeServerInstructions(withAgents.config)
    + codeModeWorkspaceGuidance(withAgents.config, { query: "", executeOnly: "" });

  assert.match(agentText, /agent_run/);
  assert.match(agentText, /worktree: true/);

  // Guidance never advertises a tool the planes do not register.
  const plainText = codeModeServerInstructions(withoutAgents.config)
    + codeModeWorkspaceGuidance(withoutAgents.config, { query: "", executeOnly: "" });

  assert.doesNotMatch(plainText, /agent_run|workflow_run|subagent/);
});

// --- Law 6: module lifecycles are deterministic, replayable state machines that fail closed -----

/**
 * Certifies one transition table against the FSM contract. `events` must be the table's whole
 * event alphabet; the law checks that against the table so a new event cannot go untested.
 */
function assertFsmLaws<S extends string, E extends string>(
  machine: string,
  table: TransitionTable<S, E>,
  initial: S,
  events: readonly E[],
): void {
  const states = Object.keys(table);
  const listedEvents = new Set(Object.values<Readonly<Partial<Record<E, S>>>>(table).flatMap((row) => Object.keys(row)));

  assert.deepEqual([...listedEvents].sort(), [...events].sort(), `${machine}: the law covers the whole event alphabet`);

  // 1. Fail closed and pure: every (state, event) pair either is listed or throws, and never mutates its input.
  for (const [state, row] of Object.entries<Readonly<Partial<Record<E, S>>>>(table)) {
    for (const event of events) {
      // SAFETY: `state` is a key of `table`, whose keys are exactly S.
      const before = fsmStart<S, E>(state as S);
      const next = row[event];

      if (next === undefined) {
        assert.throws(() => fsmStep(table, before, event, machine), InvalidTransitionError, `${machine}: ${state} + ${event} is illegal`);
        assert.equal(fsmStepOrStay(table, before, event), before, `${machine}: ${state} ignores ${event} explicitly`);
      } else {
        assert.deepEqual(fsmStep(table, before, event, machine), { state: next, transitions: 1, lastEvent: event });
        assert.ok(states.includes(next), `${machine}: ${state} + ${event} leads to a declared state`);
      }

      assert.deepEqual(before, { state, transitions: 0, lastEvent: undefined }, "a step never mutates the snapshot it was given");
      assert.ok(Object.isFrozen(before));
    }
  }

  // 2. Replay determinism: the same event log yields the identical snapshot sequence, and the
  //    transition counter is monotonic, advancing by exactly one per applied event.
  const random = prng(0xf5a + machine.length);

  for (let round = 0; round < 200; round++) {
    const log = Array.from({ length: 1 + Math.floor(random() * 12) }, () => events[Math.floor(random() * events.length)]!);
    const trace = fsmReplay(table, initial, log);

    assert.deepEqual(fsmReplay(table, initial, log), trace, `${machine}: replaying ${log.join(",")} is deterministic`);
    assert.equal(trace.length, log.length + 1);

    for (let index = 0; index < log.length; index++) {
      const before = trace[index]!;
      const after = trace[index + 1]!;
      const applied = table[before.state][log[index]!] !== undefined;

      assert.equal(after.transitions, before.transitions + (applied ? 1 : 0));
      assert.equal(after === before, !applied, "an ignored event leaves the published snapshot untouched");

      if (applied) assert.equal(after.lastEvent, log[index]);
    }
  }

  // 3. No dead state and no trap: every state is reachable from the initial one, and every state can reach a terminal one.
  const reachable = new Set<string>([initial]);
  const frontier: string[] = [initial];

  while (frontier.length > 0) {
    // SAFETY: only keys of `table` are ever pushed onto the frontier.
    for (const next of Object.values<S | undefined>(table[frontier.pop() as S])) {
      if (next !== undefined && !reachable.has(next)) {
        reachable.add(next);
        frontier.push(next);
      }
    }
  }

  assert.deepEqual([...reachable].sort(), [...states].sort(), `${machine}: every state is reachable`);

  const canFinish = new Set(Object.entries<Readonly<Partial<Record<E, S>>>>(table).flatMap(([state, row]) => (Object.keys(row).length === 0 ? [state] : [])));

  assert.ok(canFinish.size > 0, `${machine}: has a terminal state`);

  for (let pass = 0; pass < states.length; pass++) {
    for (const [state, row] of Object.entries<Readonly<Partial<Record<E, S>>>>(table)) {
      if (Object.values<S | undefined>(row).some((next) => next !== undefined && canFinish.has(next))) canFinish.add(state);
    }
  }

  assert.deepEqual([...canFinish].sort(), [...states].sort(), `${machine}: every state can reach a terminal state`);
}

test("law: every lifecycle table replays deterministically, counts transitions monotonically and fails closed", () => {
  assertFsmLaws("ProcessSession", PROCESS_SESSION_TRANSITIONS, "spawning", ["spawned", "stop", "exited", "fail", "log_flushed", "spawn_failed"]);
  assertFsmLaws("CodeModeExecution", EXECUTION_TRANSITIONS, "running", ["cancel", "complete", "fail", "cancelled"]);
  assertFsmLaws("CodeModeManager", CODE_MODE_MANAGER_TRANSITIONS, "open", ["close"]);

  // Controls: the law itself must reject a table with an unreachable state, a trap, or an untested event.
  assert.throws(() => assertFsmLaws<"idle" | "orphan" | "done", "go">("Unreachable", { idle: { go: "done" }, orphan: { go: "done" }, done: {} }, "idle", ["go"]), /every state is reachable/);
  assert.throws(() => assertFsmLaws("Trap", { idle: { go: "stuck" }, stuck: { go: "stuck" } }, "idle", ["go"]), /terminal state/);
  assert.throws(() => assertFsmLaws<"idle" | "done", "go" | "halt">("Untested", { idle: { go: "done", halt: "done" }, done: {} }, "idle", ["go"]), /whole event alphabet/);
});

test("law: a live process session publishes exactly the snapshot its event log replays to", async (t) => {
  const logDir = await mkdtemp(join(tmpdir(), "devspace-laws-fsm-"));
  const processes = new ProcessSessionManager({ logDir });

  t.after(async () => {
    await processes.shutdown();
    await rm(logDir, { recursive: true, force: true });
  });

  const replayed = (events: readonly ProcessSessionEvent[]) => fsmReplay(PROCESS_SESSION_TRANSITIONS, "spawning", events).at(-1);

  const finishing = await processes.start({ workspaceId: "ws", command: "sleep 0.2", cwd: logDir, yieldTimeMs: 0 });

  assert.deepEqual(processes.introspect("ws", finishing.sessionId!), replayed(["spawned"]));
  assert.equal((await processes.waitOwned("ws", finishing.sessionId!, 20_000)).status, "completed");
  assert.deepEqual(processes.introspect("ws", finishing.sessionId!), replayed(["spawned", "exited", "log_flushed"]));

  const stopped = await processes.start({ workspaceId: "ws", command: "sleep 30", cwd: logDir, yieldTimeMs: 0 });

  processes.terminate("ws", stopped.sessionId!);
  assert.deepEqual(processes.introspect("ws", stopped.sessionId!), replayed(["spawned", "stop"]));
  assert.equal((await processes.waitOwned("ws", stopped.sessionId!, 20_000)).status, "cancelled");
  assert.deepEqual(processes.introspect("ws", stopped.sessionId!), replayed(["spawned", "stop", "exited", "log_flushed"]));

  const timedOut = await processes.start({ workspaceId: "ws", command: "sleep 30", cwd: logDir, yieldTimeMs: 0, timeoutSeconds: 0.2 });
  const summary = await processes.waitOwned("ws", timedOut.sessionId!, 20_000);

  assert.deepEqual([summary.status, summary.timedOut], ["failed", true], "a deadline stop is reported as a timeout, not a cancellation");
  assert.throws(() => processes.introspect("ws", timedOut.sessionId!, "someone-else"), /does not exist for this caller/);
});

// --- Law 7: query structured concurrency, log error bounds & validation clarity ----------------

test("law: QueryRunner drains abortable in-flight inner calls before resolving and releases its slot", async () => {
  const registry = new CodeModeRegistry();
  let siblingAborted = false;
  let siblingSettled = false;

  registry.registrationTarget.registerTool(
    "fail_fast",
    {
      description: "Reject immediately.",
      inputSchema: { workspace_id: z.string() },
      outputSchema: { ok: z.boolean() },
      annotations: { readOnlyHint: true },
    },
    async () => {
      throw new Error("boom");
    },
  );

  registry.registrationTarget.registerTool(
    "slow_abortable",
    {
      description: "Resolve only after abort cleanup completes.",
      inputSchema: { workspace_id: z.string() },
      outputSchema: { ok: z.boolean() },
      annotations: { readOnlyHint: true },
    },
    async (_args, { signal }) => {
      await new Promise<void>((resolve) => {
        const done = () => {
          siblingAborted = true;
          setTimeout(() => {
            siblingSettled = true;
            resolve();
          }, 20);
        };

        if (signal.aborted) done();
        else signal.addEventListener("abort", done, { once: true });
      });

      return { content: [], structuredContent: { ok: true } };
    },
  );

  const runner = new QueryRunner({ defaultYieldMs: 5_000, maxYieldMs: 5_000 });

  const outcome = await runner.run(
    registry,
    "ws_law",
    "await Promise.all([tools.slow_abortable({}), tools.fail_fast({})]);",
  );

  assert.equal(outcome.status, "failed");
  assert.equal(siblingAborted, true);
  assert.equal(siblingSettled, true);
  assert.deepEqual(runner.admissionSnapshot(), { active: 0, queued: 0, rejected: 0 });
});

test("law: logToolCall bounds errors to <= 240 single-line chars and NUL commands never echo secrets", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "devspace-laws-logs-"));
  const processes = new ProcessSessionManager({ logDir: join(workDir, "logs") });
  const captured: string[] = [];
  const originalWarn = console.warn;

  console.warn = (...args: WireInput[]) => { captured.push(args.map(String).join(" ")); };

  t.after(async () => {
    console.warn = originalWarn;
    await processes.shutdown();
    await rm(workDir, { recursive: true, force: true });
  });

  const config = loadConfig(writeTestDevspaceConfig(join(workDir, "config"), {
    workspaces: { allowedRoots: [workDir] },
    logging: { level: "info", format: "json", toolCalls: true, shellCommands: false },
  }));

  logToolCall(config, {
    tool: "execute",
    workspaceId: "ws_law",
    success: false,
    durationMs: 5,
    error: `line-1\nline-2\t${"x".repeat(400)}`,
  });

  const event = z.object({ error: z.string() }).parse(JSON.parse(captured[0]!));

  assert.ok(event.error.length <= 240);
  assert.equal(/[\r\n]/.test(event.error), false);

  const secret = "SECRET_NUL_CMD_TOKEN";

  await assert.rejects(
    () => processes.start({ workspaceId: "ws_law", command: `echo ${secret}\0arg`, cwd: workDir, yieldTimeMs: 0 }),
    (error: WireInput) => error instanceof Error && /NUL/.test(error.message) && !error.message.includes(secret),
  );
});

test("law: CodeModeRegistry invalid arguments name tools.<name>, unexpected keys, and valid keys", async () => {
  const registry = new CodeModeRegistry();

  registry.registrationTarget.registerTool(
    "probe",
    {
      description: "Test tool.",
      inputSchema: {
        workspace_id: z.string(),
        pattern: z.string(),
        path: z.string().optional(),
      },
      outputSchema: { ok: z.boolean() },
      annotations: { readOnlyHint: true },
    },
    async () => ({ content: [], structuredContent: { ok: true } }),
  );

  const tool = registry.queryTools("ws_law")[0]!;

  await assert.rejects(
    async () => await tool.execute({ wrong_key: "SENSITIVE_VALUE_NEVER_ECHOED" }, { signal: new AbortController().signal }),
    (error: WireInput) => {
      if (!(error instanceof Error)) return false;

      return error.message.includes("tools.probe")
        && error.message.includes("wrong_key")
        && error.message.includes("pattern")
        && error.message.includes("path")
        && !error.message.includes("SENSITIVE_VALUE_NEVER_ECHOED");
    },
  );
});
