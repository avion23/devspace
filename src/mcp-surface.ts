import { unsafeNarrow } from "./unsafe-narrow.js";
import { isJsonString, optionalFields } from "./json-value.js";
import type { JsonObject, WireInput } from "./json-value.js";
import { readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import * as z from "zod/v4";
import { registerCqrsTools } from "./mcp/cqrs-tools.js";
import { registerReadPlaneTools } from "./read-plane/register.js";
import {
  createCodeModeRuntime,
  createCodeModeServices,
  type CodeModeRuntime,
} from "./runtime/code-mode-runtime.js";
import { registerWritePlaneTools } from "./write-plane/register.js";
import {
  isArtifactDownloadSupportedPlatform,
  registerArtifactTools,
} from "./artifact-tools.js";
import type { ServerConfig } from "./config.js";
import type { IncomingArtifactAdapter } from "./incoming-artifacts.js";
import { readFileTool } from "./pi-tools.js";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";
import { type ProcessSessionManager } from "./process-sessions.js";
import type { createReviewCheckpointManager } from "./review-checkpoints.js";
import { conversationScopeIdFromRequestMeta } from "./request-meta.js";
import { formatPathForPrompt } from "./skills.js";
import { DEVSPACE_VERSION } from "./version.js";
import type { WorkspaceActivityJournal } from "./workspace-activity-journal.js";
import { formatAgentsPath, type WorkspaceRegistry } from "./workspaces.js";
import {
  buildLocalAgentCatalog,
  type LocalAgentProviderStatus,
} from "./local-agent-catalog.js";
import {
  getToolSurface,
  type ToolSurfaceName,
} from "./tool-surfaces/index.js";
import {
  contentText,
  ensureToolCallLogged,
  logFailedToolResponse,
  logToolCall,
  resultOutputSchema,
  textBlock,
  workspaceAppDescriptorMeta,
} from "./tool-surfaces/shared.js";
import {
  WORKSPACE_APP_URI,
  toolNames,
  workspaceIdDescription,
  type ToolContent,
  type ToolSurface,
} from "./tool-surfaces/types.js";

const WORKSPACE_APP_MANIFEST_ENTRY = "workspace-app.html";

export type TrackToolActivity = <T>(operation: () => Promise<T>) => Promise<T>;

export class ToolActivityTracker {
  private readonly active = new Set<Promise<WireInput>>();

  readonly track: TrackToolActivity = <T>(operation: () => Promise<T>): Promise<T> => {
    const promise = operation();
    this.active.add(promise);
    const remove = () => this.active.delete(promise);
    void promise.then(remove, remove);

    return promise;
  };

  async waitForIdle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled(Array.from(this.active));
    }
  }
}

interface WorkspaceAppManifestEntry {
  file: string;
  css?: string[];
  isEntry?: boolean;
}

type WorkspaceAppManifest = Record<string, WorkspaceAppManifestEntry>;

export function mcpServerInfo() {
  return {
    name: "devspace",
    title: "DevSpace",
    version: DEVSPACE_VERSION,
    description:
      "Coding tools for project workspaces. Open each project or worktree once, then reuse its workspace_id.",
  };
}

export function serverInstructions(
  config: ServerConfig,
  toolSurface: ToolSurface,
): string {
  const artifactInstruction =
    config.artifactsEnabled && isArtifactDownloadSupportedPlatform()
      ? " When the user provides an attached or generated file that needs to be added to the workspace, pass the provided file directly to download_artifact with the existing workspace_id and a suitable relative destination path. Do not reconstruct attached files manually."
      : "";

  if (config.experimentalCodeMode) {
    return `${codeModeServerInstructions(config)}${artifactInstruction}`;
  }

  const showChangesInstruction =
    " If files are modified, call show_changes once after the final related change and before the final response.";

  const skills = config.skillsEnabled
    ? `When ${toolNames.openWorkspace} returns available skills and a task matches one, use ${toolNames.read} with the returned skill path before proceeding. `
    : "";

  const agents = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in available_agents_files, use ${toolNames.read} to inspect that instruction file and follow it. `;
  const common = `Call ${toolNames.openWorkspace} when starting work in a project folder or isolated worktree without a usable workspace_id, then reuse the returned workspace_id for subsequent operations in that workspace.`;

  return `${common} ${toolSurface.instructions({ agents, skills })}${artifactInstruction}${showChangesInstruction}`;
}

/** The yield windows a model must plan around, in whole seconds as shown in guidance. */
function codeModeHoldSeconds(config: ServerConfig) {
  return {
    defaultSec: Math.round(config.processes.defaultExecYieldMs / 1_000),
    maxSec: Math.round(config.processes.maxYieldMs / 1_000),
  };
}

/**
 * Server-level Code Mode instructions. Written for remote MCP hosts that cap tool calls per
 * turn, cut HTTP calls at about a minute, and prompt for approval on every tool that is not
 * `readOnlyHint: true`: default to `query`, batch mutations into one `execute`, block with `wait`.
 */
export function codeModeServerInstructions(config: ServerConfig): string {
  const { defaultSec, maxSec } = codeModeHoldSeconds(config);
  const subagents = config.subagents.enabled;

  return [
    "Call open_workspace once per project or worktree and reuse its workspace_id; it returns the tools.* signatures that scripts can call.",
    "Choose the outer tool by side effect.",
    "query is read-only and never needs approval: use it by default for all inspection, and batch every independent lookup (tools.read, tools.list, tools.search, tools.git_read, tools.job_status) into one script with Promise.all.",
    `execute can modify the workspace and may need approval on every call: put all edits${subagents ? ", shell commands and subagent dispatches" : " and shell commands"} of one step into a single script instead of sending several mutating calls${subagents ? "; start parallel subagents with several tools.agent_run calls inside that one script, with worktree: true when they edit files" : ""}.`,
    `wait is read-only and never needs approval: when execute returns running: true${subagents ? ", or a script returns subagent or workflow handles," : ""} call wait({ ids, mode }) once instead of polling with query or re-sending execute.`,
    `Each call holds at most ${maxSec}s (${defaultSec}s by default) and a turn allows a limited number of calls, so for work that takes minutes wait once or twice, then report the handles and continue in a later turn.`,
    "cancel stops running handles.",
    "Call show_changes once after the final file modification.",
  ].join(" ");
}

/**
 * Code Mode guidance returned by `open_workspace`, followed by the two disjoint sets of
 * `tools.*` signatures. Each signature is printed once: the read-only set is callable from
 * both `query` and `execute`, the other set from `execute` only.
 */
export function codeModeWorkspaceGuidance(
  config: ServerConfig,
  signatures: { query: string; executeOnly: string },
): string {
  const { defaultSec, maxSec } = codeModeHoldSeconds(config);
  const subagents = config.subagents.enabled;
  const hasExecuteTool = (name: string) => new RegExp(`^\\s*${name}\\(args:`, "m").test(signatures.executeOnly);
  const scriptWriteHint = hasExecuteTool("write") ? "String.raw / tools.write" : "String.raw";

  const executeToolExamples = [
    hasExecuteTool("edit")
      ? "tools.edit({ path, edits: [{ old_text, new_text }] })"
      : hasExecuteTool("apply_patch")
        ? "tools.apply_patch({ patch })"
        : undefined,
    hasExecuteTool("bash") && hasExecuteTool("exec_command")
      ? "tools.bash({ command }) / tools.exec_command({ cmd })"
      : hasExecuteTool("exec_command")
        ? "tools.exec_command({ cmd })"
        : undefined,
  ].filter(Boolean).join(", ");

  const bashTimeoutHint = hasExecuteTool("bash")
    ? " (yield_time_ms is in milliseconds; bash timeout is in seconds)"
    : "";

  return [
    `Code Mode: query and execute run a JavaScript async function body. Call only the exact tools.name(args) signatures declared below; workspace_id is bound for you. Top-level await and return work; there are no Node APIs (no Buffer, fs, process, timers, imports or network). Return only the data you need. In JS template literals, escape \${VAR}, \\n, and \\0 — or use ${scriptWriteHint} for multi-line shell or Python scripts.`,
    "1. Inspect with query({ code }): read-only, never needs approval. Batch independent lookups in one script with Promise.all (or Promise.allSettled when probing files that might not exist), using exact names and shapes like tools.read({ path }), tools.search({ pattern }), and tools.job_log({ id }). Example: const [pkg, hits] = await Promise.all([tools.read({ path: \"package.json\" }), tools.search({ pattern: \"TODO\" })]); return { pkg: pkg.result, hits: hits.matches };",
    `2. Change things with execute({ code }): may need approval on every call, so send one script per step with all of its edits and commands${executeToolExamples ? ` (use exact names and shapes: ${executeToolExamples})` : ""}. A shell command inside a script blocks until it exits unless you pass it yield_time_ms${bashTimeoutHint}.${subagents ? " Start parallel subagents together in that one script, for example: const runs = await Promise.all(briefs.map((prompt) => tools.agent_run({ target, prompt, worktree: true }))); return runs.map((run) => run.handle);" : ""}`,
    `3. Block with wait({ ids, mode }): read-only, never needs approval. ids takes the execution_id of a running execute, proc_<session_id> for a background command${subagents ? ", and the handle returned by agent_run or workflow_run" : ""}. Call it once instead of looping over tools.job_status or re-sending execute, which would run the script again. Never poll a background command with write_stdin or sleep loops inside execute: return its job_id (proc_<session_id>) from the script and block on it with wait.`,
    `Each call holds at most ${maxSec}s (${defaultSec}s by default). A script still running then returns running: true with an execution_id for wait. For work that takes minutes, wait once or twice, then report the handles and resume in a later turn instead of spending the turn's calls on waiting.`,
    "show_changes stays a separate tool: call it once after the final edit.",
    "--- tools.* callable in query and execute (read-only) ---",
    signatures.query,
    "--- tools.* callable in execute only (can modify) ---",
    signatures.executeOnly,
  ].join("\n");
}

export function uiBuildDirectory(): string {
  return fileURLToPath(new URL("../dist/ui", import.meta.url));
}

export function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

function formatVisibleAgent(agent: {
  name: string;
  provider: string;
  model?: string;
  effort?: string;
}): string {
  const model = agent.model ? `, model ${agent.model}` : "";
  const effort = agent.effort ? `, effort ${agent.effort}` : "";

  return `${agent.name} (${agent.provider}${model}${effort})`;
}

function formatAvailableAgentProvider(provider: {
  id: string;
  model?: string;
  effort?: string;
  note?: string;
}): string {
  const details = [
    provider.model ? `model ${provider.model}` : undefined,
    provider.effort ? `effort ${provider.effort}` : undefined,
    provider.note,
  ].filter(Boolean).join(", ");

  return `${provider.id}${details ? ` (${details})` : ""}`;
}

const workspaceSkillOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
});

const workspaceAgentsFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const workspaceLocalAgentOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
});

const workspaceLocalAgentProviderOutputSchema = z.object({
  id: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  note: z.string().optional(),
});

const workspaceAvailableAgentsFileOutputSchema = z.object({
  path: z.string(),
});

function assetBaseUrl(config: ServerConfig): string {
  return `${config.publicBaseUrl.replace(/\/+$/, "")}/mcp-app-assets`;
}

function uiManifestUrl(): URL {
  return new URL("../dist/ui/.vite/manifest.json", import.meta.url);
}

function readWorkspaceAppManifest(): WorkspaceAppManifest {
  // SAFETY: The surrounding checks or construction already match this type.
  return JSON.parse(readFileSync(uiManifestUrl(), "utf8")) as WorkspaceAppManifest;
}

function getWorkspaceAppManifestEntry(): WorkspaceAppManifestEntry {
  const manifest = readWorkspaceAppManifest();
  const entry = manifest[WORKSPACE_APP_MANIFEST_ENTRY];

  if (!entry?.file) {
    throw new Error(`Missing ${WORKSPACE_APP_MANIFEST_ENTRY} in UI manifest.`);
  }

  return entry;
}

function assetUrl(baseUrl: string, assetPath: string): string {
  return `${baseUrl}/${assetPath.replace(/^\/+/, "")}`;
}

function workspaceAppHtml(config: ServerConfig): string {
  const baseUrl = assetBaseUrl(config);
  const entry = getWorkspaceAppManifestEntry();

  const stylesheets = (entry.css ?? [])
    .map(
      (stylesheet) =>
        `    <link rel="stylesheet" crossorigin href="${assetUrl(baseUrl, stylesheet)}" />`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DevSpace Workspace</title>
    <script type="module" crossorigin src="${assetUrl(baseUrl, entry.file)}"></script>
${stylesheets}
  </head>
  <body>
    <main id="app" class="shell">
      <section class="empty">Waiting for a tool result.</section>
    </main>
  </body>
</html>`;
}

function appCsp(config: ServerConfig) {
  const publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, "");

  return {
    resourceDomains: [publicBaseUrl],
    connectDomains: [publicBaseUrl],
  };
}

async function assertWorkspaceAppAssets(): Promise<void> {
  const entry = getWorkspaceAppManifestEntry();

  const candidates = [entry.file, ...(entry.css ?? [])].map(
    (assetPath) => new URL(`../dist/ui/${assetPath}`, import.meta.url),
  );

  for (const candidate of candidates) {
    await access(candidate);
  }
}

export function createMcpServer(
  config: ServerConfig,
  surface: ToolSurfaceName,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  resolveLocalAgentProviders: () => LocalAgentProviderStatus[],
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[],
  trackToolActivity?: TrackToolActivity,
  workspaceActivityJournal?: WorkspaceActivityJournal,
): McpServer {
  const toolSurface = getToolSurface(surface);

  const server = new McpServer(
    mcpServerInfo(),
    {
      instructions: serverInstructions(config, toolSurface),
    },
  );

  // A standalone server owns its Code Mode services and shuts them down with itself.
  const codeMode = config.experimentalCodeMode
    ? createCodeModeRuntime(createCodeModeServices(config, processSessions, resolveLocalAgentProviders))
    : undefined;

  registerMcpSurface(
    server,
    config,
    toolSurface,
    workspaces,
    reviewCheckpoints,
    processSessions,
    resolveLocalAgentProviders,
    incomingArtifactAdapters,
    trackToolActivity,
    codeMode,
    workspaceActivityJournal,
  );

  if (codeMode) {
    // Scripts and the commands they start must not outlive the MCP server that ran them.
    const close = server.close.bind(server);

    server.close = async () => {
      await codeMode.executions.shutdown();
      await close();
    };

    const onclose = server.server.onclose;

    server.server.onclose = () => {
      onclose?.();
      void codeMode.executions.shutdown();
    };
  }

  return server;
}

export function registerMcpSurface(
  server: McpRegistrationTarget,
  config: ServerConfig,
  toolSurface: ToolSurface,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  resolveLocalAgentProviders: () => LocalAgentProviderStatus[],
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[],
  trackToolActivity?: TrackToolActivity,
  codeMode?: CodeModeRuntime,
  workspaceActivityJournal?: WorkspaceActivityJournal,
): void {
  const registrationTarget = withObservedToolHandlers(server, config, { trackToolActivity, workspaceActivityJournal });

  // In Code Mode the workspace tools are collected for scripts instead of being exposed to the host.
  const internalTarget = codeMode?.registry.registrationTarget ?? registrationTarget;

  registerAppResource(
    registrationTarget,
    "DevSpace Diff Card",
    WORKSPACE_APP_URI,
    {
      description: "Interactive card for viewing DevSpace file diffs.",
      _meta: {
        ui: {
          csp: appCsp(config),
        },
      },
    },
    async () => {
      await assertWorkspaceAppAssets();

      return {
        contents: [
          {
            uri: WORKSPACE_APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: workspaceAppHtml(config),
            _meta: {
              ui: {
                csp: appCsp(config),
              },
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    registrationTarget,
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Start work in a project directory or isolated worktree when no usable workspace_id exists for it. During continued work, reuse the existing workspace_id instead of calling this tool again. By default this uses the actual checkout; set mode=\"worktree\" for isolated or parallel work.",
      inputSchema: {
        path: z
          .string()
          .describe(
            "Absolute path, or a leading-tilde home path such as ~/project, to a project directory inside an allowed root.",
          ),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe(
            "Defaults to checkout, which works in the actual directory. Use worktree for isolated or parallel Git work.",
          ),
        base_ref: z
          .string()
          .max(256)
          .refine((value) => !/[\0\r\n]/.test(value), "Git base refs cannot contain NUL or newline.")
          .optional()
          .describe("Git ref to base a worktree on. Only used with mode=\"worktree\". Defaults to HEAD."),
      },
      outputSchema: {
        workspace_id: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        source_root: z.string().optional(),
        worktree: z
          .object({
            path: z.string(),
            base_ref: z.string(),
            base_sha: z.string(),
            dirty_source: z.boolean(),
            detached: z.boolean(),
            managed: z.boolean(),
          })
          .optional(),
        agents_files: z.array(workspaceAgentsFileOutputSchema).optional(),
        available_agents_files: z.array(workspaceAvailableAgentsFileOutputSchema).optional(),
        skills: z.array(workspaceSkillOutputSchema).optional(),
        agent_providers: z.array(workspaceLocalAgentProviderOutputSchema).optional(),
        agents: z.array(workspaceLocalAgentOutputSchema).optional(),
        skill_diagnostics: z.array(z.unknown()).optional(),
        review: z.discriminatedUnion("available", [
          z.object({ available: z.literal(true) }),
          z.object({
            available: z.literal(false),
            reason: z.string(),
          }),
        ]),
        instruction: z.string(),
        ...optionalFields(codeMode ? {
          code_mode: z.object({
            language: z.literal("javascript"),
            query_signatures: z.string()
              .describe("Declarations of the read-only tools.* callable from query and execute."),
            execute_only_signatures: z.string()
              .describe("Declarations of the tools.* that can modify state, callable from execute only."),
          }),
        } : undefined),
      },
      ...workspaceAppDescriptorMeta(config),
      annotations: { readOnlyHint: true },
    },
    async ({ path, mode, base_ref }, { _meta }) => {
      const startedAt = performance.now();
      const baseRef = base_ref;

      const {
        workspace,
        agentsFiles,
        availableAgentsFiles,
        workspaceReused,
        includeBootstrapContext,
      } = await workspaces.openWorkspace(
        { path, mode, baseRef },
        { conversationScopeId: conversationScopeIdFromRequestMeta(_meta) },
      );

      const review = await reviewCheckpoints.initializeWorkspace({
        workspaceId: workspace.id,
        root: workspace.root,
      });

      const preloadSubagents = config.subagents.enabled
        && config.subagents.instructions === "preload";

      const subagentsSkill = workspace.skills.find((skill) => skill.name === "subagents");

      const preloadedSubagentInstructions = preloadSubagents && subagentsSkill
        ? readFileSync(subagentsSkill.filePath, "utf8")
        : undefined;

      const cardSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .filter((skill) => !(preloadSubagents && skill.name === "subagents"))
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));

      const agentCatalog = buildLocalAgentCatalog(
        config.subagents,
        workspace.agentProfiles,
        resolveLocalAgentProviders(),
      );

      const cardAgentProviders = agentCatalog.providers
        .filter((provider) => provider.usable)
        .map((provider) => ({
          id: provider.id,
          model: provider.model,
          effort: provider.effort,
          note: provider.note,
        }));

      const cardAgents = agentCatalog.profiles;

      const cardAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));

      const cardAvailableAgentsFiles = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));

      const visibleSkills = includeBootstrapContext ? cardSkills : [];
      const visibleAgentProviders = includeBootstrapContext ? cardAgentProviders : [];
      const visibleAgents = includeBootstrapContext ? cardAgents : [];
      const loadedAgentsFiles = includeBootstrapContext ? cardAgentsFiles : [];
      const availableAgentsFileOutputs = includeBootstrapContext ? cardAvailableAgentsFiles : [];

      const cardInstruction = config.skillsEnabled
        ? "Use this workspace_id for subsequent work in this project. Keep reusing it while working in this project. Follow loaded agents_files instructions. Before working under a path listed in available_agents_files, read that instruction file. When a task matches an available skill in skills, read its path before proceeding."
        : "Use this workspace_id for subsequent work in this project. Keep reusing it while working in this project. Follow loaded agents_files instructions. Before working under a path listed in available_agents_files, read that instruction file.";

      const workspaceInstruction = workspaceReused
        ? [
            `Workspace already open as ${workspace.id}.`,
            "Continue with this workspace_id.",
            "Keep following the project instructions, nested instruction files, skills, agent profiles, and diagnostics already provided for this workspace.",
          ].join("\n\n")
        : workspace.mode === "worktree"
          ? "Use this workspace_id for subsequent work in this isolated worktree. Keep reusing it while working in this worktree. Follow the project instructions, nested instruction files, skills, agent profiles, and diagnostics returned for it."
          : cardInstruction;

      const instruction = preloadedSubagentInstructions && includeBootstrapContext
        ? [
            workspaceInstruction,
            "Subagent workflow instructions:",
            preloadedSubagentInstructions,
          ].join("\n\n")
        : workspaceInstruction;

      const codeModeSignatures = codeMode
        ? {
            language: "javascript" as const,
            query_signatures: codeMode.registry.querySignatures(),
            execute_only_signatures: codeMode.registry.executeOnlySignatures(),
          }
        : undefined;

      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            workspaceReused
              ? `Workspace already open as ${workspace.id}.`
              : workspace.mode === "worktree"
                ? `Opened isolated worktree workspace ${workspace.id}.`
                : `Opened workspace ${workspace.id}.`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions: ${loadedAgentsFiles.map((file) => file.path).join(", ")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
              : undefined,
            visibleSkills.length > 0
              ? `Available skills: ${visibleSkills.map((skill) => skill.name).join(", ")}`
              : undefined,
            visibleAgentProviders.length > 0
              ? `Available subagent providers: ${visibleAgentProviders.map(formatAvailableAgentProvider).join(", ")}`
              : undefined,
            visibleAgents.length > 0
              ? `Available subagent profiles: ${visibleAgents.map(formatVisibleAgent).join(", ")}`
              : undefined,
            instruction,
            codeModeSignatures
              ? codeModeWorkspaceGuidance(config, {
                  query: codeModeSignatures.query_signatures,
                  executeOnly: codeModeSignatures.execute_only_signatures,
                })
              : undefined,
          ].filter(Boolean).join("\n"),
        },
      ];

      logToolCall(config, {
        tool: "open_workspace",
        workspaceId: workspace.id,
        path: workspace.root,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: resultContent,
        _meta: {
          card: {
            workspaceId: workspace.id,
            root: workspace.root,
            path: workspace.root,
            mode: workspace.mode,
            workspaceReused,
            includeBootstrapContext,
            sourceRoot: workspace.sourceRoot,
            worktree: workspace.worktree,
            agentsFiles: cardAgentsFiles,
            availableAgentsFiles: cardAvailableAgentsFiles,
            skills: cardSkills,
            agentProviders: cardAgentProviders,
            agents: cardAgents,
            review,
            instruction: cardInstruction,
            summary: {
              mode: workspace.mode,
              agentsFiles: cardAgentsFiles.length,
              availableAgentsFiles: cardAvailableAgentsFiles.length,
              skills: cardSkills.length,
              agentProviders: cardAgentProviders.length,
              agents: cardAgents.length,
            },
          },
        },
        structuredContent: {
          workspace_id: workspace.id,
          root: workspace.root,
          mode: workspace.mode,
          source_root: workspace.sourceRoot,
          worktree: workspace.worktree
            ? {
                path: workspace.worktree.path,
                base_ref: workspace.worktree.baseRef,
                base_sha: workspace.worktree.baseSha,
                dirty_source: workspace.worktree.dirtySource,
                detached: workspace.worktree.detached,
                managed: workspace.worktree.managed,
              }
            : undefined,
          review,
          ...optionalFields(includeBootstrapContext ? {
                agents_files: loadedAgentsFiles,
                available_agents_files: availableAgentsFileOutputs,
                skills: visibleSkills,
                agent_providers: visibleAgentProviders,
                agents: visibleAgents,
                skill_diagnostics: workspace.skillDiagnostics,
              } : undefined),
          instruction,
          ...optionalFields(codeModeSignatures ? { code_mode: codeModeSignatures } : undefined),
        },
      };
    },
  );

  internalTarget.registerTool(
    toolNames.read,
    {
      title: "Read file",
      description:
        [
          "Read all or part of a file in a workspace, or the exact ~/.claude/CLAUDE.md file (read-only, no symlink redirection).",
          "Use this tool to inspect relevant AGENTS.md or CLAUDE.md files listed by open_workspace before working in nested directories.",
          config.skillsEnabled
            ? "If available skills were returned and a task matches one, read the returned skill path before proceeding."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      inputSchema: {
        workspace_id: z
          .string()
          .describe(workspaceIdDescription),
        path: z
          .string()
          .describe(
            config.skillsEnabled
              ? "File path relative to the workspace root, a skill path returned by open_workspace, or ~/.claude/CLAUDE.md."
              : "File path to read, relative to the workspace root, or ~/.claude/CLAUDE.md.",
          ),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-indexed line number to start reading from."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema(),
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id, ...input }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workspace = await workspaces.getWorkspace(workspaceId);
      const readPath = await workspaces.resolveReadPath(workspace, input.path);

      const response = await readFileTool(
        { ...input, path: readPath.absolutePath },
        { cwd: workspace.root },
        readPath.ancestorRoot,
      );

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);

        return response;
      }

      logToolCall(config, {
        tool: toolNames.read,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  toolSurface.register({
    server: internalTarget,
    config,
    workspaces,
    processSessions,
    inCodeMode: codeMode !== undefined,
  });

  if (codeMode) {
    registerReadPlaneTools({
      target: internalTarget,
      config,
      workspaces,
      jobs: codeMode.jobs,
      agents: codeMode.agents,
    });

    registerWritePlaneTools({
      target: internalTarget,
      config,
      workspaces,
      agents: codeMode.agents,
    });

    registerCqrsTools({
      target: registrationTarget,
      config,
      workspaces,
      registry: codeMode.registry,
      executions: codeMode.executions,
      queries: codeMode.queries,
      jobs: codeMode.jobs,
    });
  }

  registerAppTool(
    registrationTarget,
    "show_changes",
    {
      title: "Show changes",
      description:
        "Show the changes made in this turn for an open workspace. Call this once after the final related file change and before your final response so the user can review the combined diff. Do not call it after each individual file change.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
      },
      outputSchema: resultOutputSchema({
        workspace_id: z.string(),
        review_ref: z.string().regex(/^[0-9a-f]{40,64}$/),
      }),
      ...workspaceAppDescriptorMeta(config),
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id }, { _meta }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workspace = await workspaces.getWorkspace(workspaceId);

      const reviewRef = isJsonString(_meta?.["devspace/reviewRef"])
        ? _meta["devspace/reviewRef"]
        : undefined;

      const review = reviewRef
        ? await reviewCheckpoints.reviewByRef({
            workspaceId,
            root: workspace.root,
            reviewRef,
          })
        : await reviewCheckpoints.reviewChanges({
            workspaceId,
            root: workspace.root,
            markReviewed: true,
          });

      const content = [textBlock(review.result)];
      logToolCall(config, {
        tool: "show_changes",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content,
        _meta: {
          card: {
            workspaceId,
            summary: review.summary,
            files: review.files,
            payload: {
              patch: review.patch,
            },
          },
        },
        structuredContent: {
          workspace_id: workspaceId,
          review_ref: review.reviewRef,
          result: contentText(content),
        },
      };
    },
  );

  if (config.artifactsEnabled && isArtifactDownloadSupportedPlatform()) {
    registerArtifactTools(registrationTarget, {
      config,
      workspaces,
      incomingArtifactAdapters,
    });
  }
}

const workspaceScopedArgumentsSchema = z.object({ workspace_id: z.string() }).passthrough();

const toolErrorResultSchema = z.object({ isError: z.literal(true) }).passthrough();

/**
 * Wraps every host-facing tool handler so that each call is tracked for shutdown, journaled when
 * activity capture is on, and always leaves a `tool_call` log event, whether or not the handler
 * got far enough to log one itself.
 */
function withObservedToolHandlers(
  server: McpRegistrationTarget,
  config: ServerConfig,
  options: {
    trackToolActivity?: TrackToolActivity;
    workspaceActivityJournal?: WorkspaceActivityJournal;
  },
): McpRegistrationTarget {
  return {
    // SAFETY: The surrounding checks or construction already match this type.
    registerTool: ((...args: WireInput[]) => {
      // SAFETY: The surrounding checks or construction already match this type.
      const toolName = unsafeNarrow<string>(args[0]);
      const handler = unsafeNarrow<(...handlerArgs: WireInput[]) => WireInput>(args.at(-1));

      return unsafeNarrow<(...callArgs: WireInput[]) => WireInput>(server.registerTool.bind(server))(
        ...args.slice(0, -1),
        (...handlerArgs: WireInput[]) => {
          const operation = () => Promise.resolve(handler(...handlerArgs));

          const observedOperation = options.workspaceActivityJournal
            ? () => options.workspaceActivityJournal!.capture({
                toolName,
                arguments: handlerArgs[0],
                // SAFETY: The surrounding checks or construction already match this type.
                extra: (handlerArgs[1] ?? {}) as JsonObject,
                operation,
              })
            : operation;

          const scoped = workspaceScopedArgumentsSchema.safeParse(handlerArgs[0]);

          return ensureToolCallLogged(
            config,
            { tool: toolName, ...optionalFields(scoped.success ? { workspaceId: scoped.data.workspace_id } : undefined) },
            () => (options.trackToolActivity ? options.trackToolActivity(observedOperation) : observedOperation()),
            (result) => toolErrorResultSchema.safeParse(result).success,
          );
        },
      );
    }) as McpRegistrationTarget["registerTool"],
    registerResource: server.registerResource.bind(server),
  };
}
