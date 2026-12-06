import { unsafeNarrow } from "./unsafe-narrow.js";
import { isObjectValue, isJsonString, isJsonNumber, optionalFields } from "./json-value.js";
import type { WireInput, JsonObject } from "./json-value.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { hostHeaderValidation, localhostHostValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { createOAuthMetadata, mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import * as z from "zod/v4";
import { CodeModeRegistry } from "./code-mode-registry.js";
import { CodeModeExecutions, MAX_CODE_MODE_YIELD_MS, type ExecutionSnapshot } from "./code-mode-executions.js";
import {
  isArtifactDownloadSupportedPlatform,
  registerArtifactTools,
} from "./artifact-tools.js";
import { loadConfig, type ServerConfig } from "./config.js";
import {
  createOpenAIIncomingArtifactAdapter,
  type IncomingArtifactAdapter,
} from "./incoming-artifacts.js";
import {
  logEvent,
  requestIp,
  requestPath,
} from "./logger.js";
import { readFileTool } from "./pi-tools.js";
import { PAGE_SECURITY_POLICY, SingleUserOAuthProvider } from "./oauth-provider.js";
import { redirectUriAllowed } from "./oauth-store.js";
import {
  compileMcpRegistrationSurface,
  createModernMcpServerAdapter,
  modernMcpAdapterErrorLogFields,
  type McpRegistrationTarget,
} from "./mcp-modern-server.js";
import { LOCAL_CALLER_ID, ProcessSessionManager } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { conversationScopeIdFromRequestMeta } from "./request-meta.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { formatPathForPrompt } from "./skills.js";
import { DEVSPACE_VERSION } from "./version.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { WorkspaceActivityJournal } from "./workspace-activity-journal.js";
import { WorkspaceActivityStore } from "./workspace-activity-store.js";
import { createWorkspaceWebRouter, WORKSPACE_WEB_PATH, workspaceWebUrl } from "./workspace-web.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";
import {
  getLocalAgentProviderAvailabilitySnapshot,
} from "./local-agent-availability.js";
import {
  buildLocalAgentCatalog,
  buildLocalAgentProviderStatuses,
  formatLocalAgentProviderStatusSummary,
  type LocalAgentProviderStatus,
} from "./local-agent-catalog.js";
import {
  detectToolSurface,
  getToolSurface,
  type ToolSurfaceName,
} from "./tool-surfaces/index.js";
import {
  contentText,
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

const oauthClientCredentialBodySchema = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
}).passthrough();

function mcpServerInfo() {
  return {
    name: "devspace",
    title: "DevSpace",
    version: DEVSPACE_VERSION,
    description:
      "Coding tools for project workspaces. Open each project or worktree once, then reuse its workspace_id.",
  };
}

interface RunningServer {
  app: express.Express;
  config: ServerConfig;
  localAgentProviders: LocalAgentProviderStatus[];
  close(): Promise<void>;
}

// Keep the local origin alive longer than the reverse proxy's pooled connection.
// Node must also advertise this timeout itself, so MCP responses drop hop-by-hop headers below.
export const DEVSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS = 5 * 60 * 1_000;

export function configureHttpServer(httpServer: HttpServer): void {
  httpServer.keepAliveTimeout = DEVSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS;
}

type TrackToolActivity = <T>(operation: () => Promise<T>) => Promise<T>;

class ToolActivityTracker {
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

function serverInstructions(
  config: ServerConfig,
  toolSurface: ToolSurface,
): string {
  if (config.experimentalCodeMode) {
    return "Call open_workspace once per project or worktree, then use the returned Code Mode tool signatures to call workspace primitives through execute. Await relevant operations; use poll_execution for long-running scripts and cancel_execution when no longer needed. Call show_changes after file modifications.";
  }

  const artifactInstruction =
    config.artifactsEnabled && isArtifactDownloadSupportedPlatform()
      ? " When the user provides an attached or generated file that needs to be added to the workspace, pass the provided file directly to download_artifact with the existing workspace_id and a suitable relative destination path. Do not reconstruct attached files manually."
      : "";

  const showChangesInstruction =
    " If files are modified, call show_changes once after the final related change and before the final response.";

  const skills = config.skillsEnabled
    ? `When ${toolNames.openWorkspace} returns available skills and a task matches one, use ${toolNames.read} with the returned skill path before proceeding. `
    : "";

  const agents = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in available_agents_files, use ${toolNames.read} to inspect that instruction file and follow it. `;
  const common = `Call ${toolNames.openWorkspace} when starting work in a project folder or isolated worktree without a usable workspace_id, then reuse the returned workspace_id for subsequent operations in that workspace.`;

  return `${common} ${toolSurface.instructions({ agents, skills })}${artifactInstruction}${showChangesInstruction}`;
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

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id,
  });
}

// ChatGPT may retain the pre-snake_case workspace argument in cached tool calls.
// Normalize only that known alias at the HTTP edge; the public schema remains canonical.
function normalizeCachedWorkspaceArgument(body: WireInput): boolean {
  if (!body || !isObjectValue(body) || Array.isArray(body)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const request = body as JsonObject;

  if (request.method !== "tools/call") return true;
  const params = request.params;

  if (!params || !isObjectValue(params) || Array.isArray(params)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const args = (params as JsonObject).arguments;

  if (!args || !isObjectValue(args) || Array.isArray(args)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const values = args as JsonObject;

  if (!Object.hasOwn(values, "workspaceId")) return true;

  if (Object.hasOwn(values, "workspace_id") && values.workspace_id !== values.workspaceId) {
    return false;
  }

  if (!Object.hasOwn(values, "workspace_id")) values.workspace_id = values.workspaceId;
  delete values.workspaceId;

  return true;
}

function requestLogFields(req: Request, config: ServerConfig): JsonObject {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: refererOrigin(req.header("referer")),
    contentLength: req.header("content-length"),
  };
}

function refererOrigin(referer: string | undefined): string | undefined {
  if (!referer) return undefined;

  try {
    return new URL(referer).origin;
  } catch {
    return undefined;
  }
}

function rpcRequestLogFields(body: WireInput): JsonObject {
  if (!body || !isObjectValue(body) || Array.isArray(body)) return {};
  // SAFETY: The surrounding checks or construction already match this type.
  const request = body as { id?: unknown; method?: unknown };

  return {
    rpcId: isJsonString(request.id) ? request.id.slice(0, 128) : isJsonNumber(request.id) ? request.id : undefined,
    rpcMethod: isJsonString(request.method) ? request.method.slice(0, 128) : undefined,
  };
}

function bodyParserErrorStatus(error: Error): 400 | 413 | undefined {
  const parserError = z.object({ type: z.string() }).passthrough().safeParse(error);

  if (!parserError.success) return undefined;

  if (parserError.data.type === "entity.too.large") return 413;

  if (/^(entity|request|encoding|charset)\./.test(parserError.data.type)) return 400;

  return undefined;
}

// Middleware errors such as a missing static file carry their own 4xx status.
function clientErrorStatus(error: Error): number | undefined {
  const clientError = z.object({ status: z.number().int() }).safeParse(error);

  if (!clientError.success) return undefined;

  const { status } = clientError.data;

  return status >= 400 && status < 500 ? status : undefined;
}

function httpErrorLabel(status: number): string {
  if (status === 413) return "Payload too large";

  if (status === 400) return "Bad request";

  if (status === 404) return "Not found";

  if (status === 405) return "Method not allowed";

  return status < 500 ? "Request failed" : "Internal server error";
}

function nodeMcpResponse(response: globalThis.Response): globalThis.Response {
  const headers = new Headers(response.headers);

  // Connection is hop-by-hop state owned by Node's HTTP server. Preserving an
  // application-supplied value prevents Node from advertising its real socket
  // lifetime and can make a proxy reuse a connection while the server closes it.
  headers.delete("connection");
  headers.delete("keep-alive");
  headers.delete("transfer-encoding");

  return new globalThis.Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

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

function uiBuildDirectory(): string {
  return fileURLToPath(new URL("../dist/ui", import.meta.url));
}

function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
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
  const toolSurface = getToolSurface(config.experimentalCodeMode ? "codex" : surface);

  const server = new McpServer(
    mcpServerInfo(),
    {
      instructions: serverInstructions(config, toolSurface),
    },
  );

  const codeModeRegistry = config.experimentalCodeMode ? new CodeModeRegistry() : undefined;
  const codeModeExecutions = codeModeRegistry ? new CodeModeExecutions(codeModeRegistry, processSessions) : undefined;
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
    codeModeRegistry,
    codeModeExecutions,
    workspaceActivityJournal,
  );

  if (codeModeExecutions) {
    // Scripts and the commands they start must not outlive the MCP server that ran them.
    const close = server.close.bind(server);
    server.close = async () => {
      await codeModeExecutions.shutdown();
      await close();
    };

    const onclose = server.server.onclose;
    server.server.onclose = () => {
      onclose?.();
      void codeModeExecutions.shutdown();
    };
  }

  return server;
}

function registerMcpSurface(
  server: McpRegistrationTarget,
  config: ServerConfig,
  toolSurface: ToolSurface,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  resolveLocalAgentProviders: () => LocalAgentProviderStatus[],
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[],
  trackToolActivity?: TrackToolActivity,
  codeModeRegistry?: CodeModeRegistry,
  codeModeExecutions?: CodeModeExecutions,
  workspaceActivityJournal?: WorkspaceActivityJournal,
): void {
  const registrationTarget = trackToolActivity || workspaceActivityJournal
    ? withObservedToolHandlers(server, { trackToolActivity, workspaceActivityJournal })
    : server;

  const internalTarget = codeModeRegistry?.registrationTarget ?? registrationTarget;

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
        ...optionalFields(codeModeRegistry ? {
          code_mode: z.object({
            language: z.literal("javascript"),
            tool_signatures: z.string(),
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

      const codeMode = codeModeRegistry
        ? { language: "javascript" as const, tool_signatures: codeModeRegistry.signatures() }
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
            codeMode ? [
              "Code Mode: tools below are available inside execute({code}) as tools.name(args), with workspace_id automatically bound.",
              "Scripts are JavaScript async function bodies: top-level await and return work. No Node APIs, filesystem, imports, or network.",
              "Use Promise.allSettled for independent calls; await operations whose completion matters. Check running process results and poll them using tools.write_stdin.",
              "Scripts longer than the initial yield return execution_id; use poll_execution. Native show_changes remains a separate MCP tool.",
              codeMode.tool_signatures,
            ].join("\n") : undefined,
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
          ...optionalFields(codeMode ? { code_mode: codeMode } : undefined),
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
  });

  if (codeModeExecutions) {
    registerCodeModeTools(registrationTarget, workspaces, codeModeExecutions);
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

function executionResponse(snapshot: ExecutionSnapshot) {
  const calls = snapshot.calls?.map(({ name, status, durationMs }) => ({
    tool: name,
    status,
    duration_ms: Math.round(durationMs),
  }));

  const structured = {
    ...snapshot,
    calls,
    value: snapshot.result ?? null,
    result: snapshot.result ?? null,
    output: snapshot.output ?? [],
  };

  return {
    content: [textBlock(JSON.stringify(structured))],
    structuredContent: { ...structured, result: JSON.stringify(structured.result) },
  };
}

function registerCodeModeTools(
  target: McpRegistrationTarget,
  workspaces: WorkspaceRegistry,
  executions: CodeModeExecutions,
): void {
  const yieldSchema = z.number().int().min(0).max(MAX_CODE_MODE_YIELD_MS).optional();

  const outputSchema = resultOutputSchema({
    execution_id: z.string(),
    running: z.boolean(),
    status: z.enum(["running", "completed", "failed", "cancelled"]),
    value: z.unknown().optional(),
    output: z.array(z.string()).optional(),
    error: z.string().optional(),
    calls: z.array(z.object({
      tool: z.string(),
      status: z.enum(["ok", "error", "cancelled"]),
      duration_ms: z.number(),
    })).optional(),
  });

  target.registerTool("execute", {
    title: "Execute JavaScript",
    description: "Execute confined JavaScript using tools declared by open_workspace. If still running after the yield window, returns execution_id for poll_execution.",
    inputSchema: {
      workspace_id: z.string(),
      code: z.string().min(1),
      yield_time_ms: yieldSchema,
    },
    outputSchema,
  }, async ({ workspace_id, code, yield_time_ms }, { authInfo }) => {
    await workspaces.getWorkspace(workspace_id);

    return executionResponse(await executions.start(
      workspace_id,
      code,
      yield_time_ms,
      authInfo?.clientId ?? LOCAL_CALLER_ID,
    ));
  });
  target.registerTool("poll_execution", {
    title: "Poll JavaScript execution",
    description: "Wait for the result of an existing execute invocation without restarting its script.",
    inputSchema: {
      workspace_id: z.string(),
      execution_id: z.string(),
      yield_time_ms: yieldSchema,
    },
    outputSchema,
    annotations: { readOnlyHint: true },
  }, async ({ workspace_id, execution_id, yield_time_ms }, { authInfo }) => {
    await workspaces.getWorkspace(workspace_id);

    return executionResponse(await executions.poll(
      workspace_id,
      execution_id,
      yield_time_ms,
      authInfo?.clientId ?? LOCAL_CALLER_ID,
    ));
  });
  target.registerTool("cancel_execution", {
    title: "Cancel JavaScript execution",
    description: "Request cancellation of a running JavaScript execution and owned subprocesses.",
    inputSchema: { workspace_id: z.string(), execution_id: z.string() },
    outputSchema,
  }, async ({ workspace_id, execution_id }, { authInfo }) => {
    await workspaces.getWorkspace(workspace_id);

    return executionResponse(await executions.cancel(
      workspace_id,
      execution_id,
      authInfo?.clientId ?? LOCAL_CALLER_ID,
    ));
  });
}

function withObservedToolHandlers(
  server: McpRegistrationTarget,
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

          return options.trackToolActivity
            ? options.trackToolActivity(observedOperation)
            : observedOperation();
        },
      );
    }) as McpRegistrationTarget["registerTool"],
    registerResource: server.registerResource.bind(server),
  };
}

export interface CreateServerOptions {
  incomingArtifactAdapters?: readonly IncomingArtifactAdapter[];
}

// The MCP SDK's createMcpExpressApp puts its 16 MiB JSON parser before bearer
// auth. Keep that limit for verified tokens only; public requests get 64 KiB.
const MCP_JSON_BODY_LIMIT = "16mb"; // a 5 MiB file after JSON escaping
const UNAUTHENTICATED_JSON_BODY_LIMIT = "64kb";
const UNAUTHENTICATED_JSON_BODY_LIMIT_BYTES = 64 * 1024;

function createMcpApp(
  host: string,
  allowedHosts: string[] | undefined,
  oauthProvider: SingleUserOAuthProvider,
): express.Express {
  const app = express();
  app.disable("x-powered-by");

  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", `${PAGE_SECURITY_POLICY}; form-action 'self'`);
    next();
  });

  app.use((_req, res, next) => {
    res.locals.requestId = randomUUID();
    next();
  });

  if (allowedHosts) {
    app.use(hostHeaderValidation(allowedHosts));
  } else if (["127.0.0.1", "localhost", "::1"].includes(host)) {
    app.use(localhostHostValidation());
  }

  const unauthenticatedJsonParser = express.json({ limit: UNAUTHENTICATED_JSON_BODY_LIMIT });
  const authenticatedJsonParser = express.json({ limit: MCP_JSON_BODY_LIMIT });

  const parseUnauthenticatedJson = (req: Request, res: Response, next: NextFunction) => {
    const contentLength = Number(req.header("content-length"));

    if (req.is("application/json") && Number.isFinite(contentLength) && contentLength > UNAUTHENTICATED_JSON_BODY_LIMIT_BYTES) {
      res.status(413).json({ error: "Payload too large" });

      return;
    }

    unauthenticatedJsonParser(req, res, next);
  };

  // After Host validation, so a disallowed Host is answered 403 without its body being read.
  app.use((req, res, next) => {
    // Express matches "/mcp" and "/mcp/" to app.all("/mcp", …) below.
    if (req.path !== "/mcp" && req.path !== "/mcp/") return parseUnauthenticatedJson(req, res, next);

    const token = req.header("authorization")?.match(/^Bearer\s+(\S+)/i)?.[1];

    if (!token) return parseUnauthenticatedJson(req, res, next);

    void oauthProvider.verifyAccessToken(token).then(
      () => authenticatedJsonParser(req, res, next),
      () => parseUnauthenticatedJson(req, res, next),
    );
  });

  return app;
}

export function createServer(
  config = loadConfig(),
  options: CreateServerOptions = {},
): RunningServer {
  const incomingArtifactAdapters = options.incomingArtifactAdapters
    ?? [createOpenAIIncomingArtifactAdapter()];

  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));

  const issuerUrl = new URL(config.publicBaseUrl);
  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);

  // RFC 9207: advertise that authorization responses carry `iss`.
  const oauthMetadata = {
    ...createOAuthMetadata({
      provider: oauthProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      scopesSupported: config.oauth.scopes,
    }),
    authorization_response_iss_parameter_supported: true,
  };

  const protectedResourceMetadataPath = new URL(getOAuthProtectedResourceMetadataUrl(resourceServerUrl)).pathname;

  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "devspace"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });

  const app = createMcpApp(config.host, allowedHosts, oauthProvider);

  const workspaceStore = createWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const reviewCheckpoints = createReviewCheckpointManager();
  const processSessions = new ProcessSessionManager({ logDir: join(config.stateDir, "process-logs") });
  const codeModeRegistry = config.experimentalCodeMode ? new CodeModeRegistry() : undefined;
  const codeModeExecutions = codeModeRegistry ? new CodeModeExecutions(codeModeRegistry, processSessions) : undefined;
  const toolActivities = new ToolActivityTracker();
  const workspaceActivity = new WorkspaceActivityStore(config.stateDir, config.activity.maxTurns);

  const workspaceActivityJournal = config.activity.enabled
    ? new WorkspaceActivityJournal(workspaceActivity, (error) => {
      logEvent(config.logging, "warn", "workspace_activity_journal_error", {
        error: error instanceof Error ? error.message : String(error),
      });
    })
    : undefined;

  const localAgentProviders = buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const resolveLocalAgentProviders = () => buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const compileModernSurface = (name: ToolSurfaceName) => {
    const toolSurface = getToolSurface(config.experimentalCodeMode ? "codex" : name);

    const bind = compileMcpRegistrationSurface((target) => {
      registerMcpSurface(
        target,
        config,
        toolSurface,
        workspaces,
        reviewCheckpoints,
        processSessions,
        resolveLocalAgentProviders,
        incomingArtifactAdapters,
        toolActivities.track,
        codeModeRegistry,
        codeModeExecutions,
        workspaceActivityJournal,
      );
    });

    return { toolSurface, bind };
  };

  const modernSurfaces = {
    codex: compileModernSurface("codex"),
    claude: compileModernSurface("claude"),
  } satisfies Record<ToolSurfaceName, ReturnType<typeof compileModernSurface>>;

  const logMcpHandlerError = (error: Error) => logEvent(
    config.logging,
    "error",
    "mcp_handler_error",
    modernMcpAdapterErrorLogFields(error),
  );

  // An explicit tools.mode wins so existing setups keep their tools. Otherwise
  // the registered OAuth client identifies the connector, so a host keeps the
  // same tool list across requests. The User-Agent only fills in when the
  // client name and redirect hosts are unrecognised.
  const mcpHandler = createMcpHandler(async ({ authInfo, requestInfo }) => {
    const client = authInfo
      ? await oauthProvider.clientsStore.getClient(authInfo.clientId)
      : undefined;

    const { toolSurface, bind } = modernSurfaces[config.toolSurfaceOverride ?? detectToolSurface({
      clientName: client?.client_name,
      redirectUris: client?.redirect_uris.map(String),
      userAgent: requestInfo?.headers.get("user-agent") ?? undefined,
    })];

    const adapter = createModernMcpServerAdapter(
      mcpServerInfo(),
      { instructions: serverInstructions(config, toolSurface) },
    );

    bind(adapter.registrationTarget);

    return adapter.server;
  }, {
    legacy: "stateless",
    onerror: logMcpHandlerError,
  });

  const mcpNodeHandler = toNodeHandler({
    fetch: async (request, options) => nodeMcpResponse(await mcpHandler.fetch(request, options)),
  }, {
    onerror: logMcpHandlerError,
  });

  if (config.logging.trustProxy) {
    app.set("trust proxy", config.logging.trustProxy);
  }

  app.use((req, res, next) => {
    // SAFETY: createMcpApp assigns the request ID before installing the parser and routes.
    const requestId = res.locals.requestId as string;
    const startedAt = performance.now();
    const path = requestPath(req);

    const shouldLogRequest = config.logging.requests
      && (config.logging.assets || !path.startsWith("/mcp-app-assets"));

    let finished = false;

    if (shouldLogRequest) {
      logEvent(config.logging, "debug", "http_request_start", {
        requestId,
        method: req.method,
        path,
        ...requestLogFields(req, config),
        ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
      });
    }

    res.on("finish", () => {
      finished = true;

      if (!shouldLogRequest) return;

      logEvent(config.logging, "info", "http_request", {
        requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
        ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
      });
    });

    res.on("close", () => {
      if (finished || !shouldLogRequest) return;
      logEvent(config.logging, "warn", "http_request_aborted", {
        requestId,
        method: req.method,
        path,
        headersSent: res.headersSent,
        ...optionalFields(res.headersSent ? { status: res.statusCode } : undefined),
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
        ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
      });
    });

    next();
  });

  // ChatGPT's strict discovery also probes the bare protected-resource path
  // and the /mcp-suffixed authorization-server path. Rewrite those GETs to
  // the canonical documents the SDK router serves (RFC 9728/8414 paths).
  app.use((req, _res, next) => {
    if (req.method !== "GET") return next();
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";

    if (req.path === "/.well-known/oauth-protected-resource" && protectedResourceMetadataPath !== req.path) {
      req.url = protectedResourceMetadataPath + query;
    } else if (req.path === "/.well-known/oauth-authorization-server/mcp") {
      req.url = `/.well-known/oauth-authorization-server${query}`;
    }

    next();
  });

  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(oauthMetadata);
  });

  // RFC 9207 requires `iss` on every authorization response redirect,
  // including the SDK's error redirects, which bypass the provider.
  app.use("/authorize", (_req: Request, res: Response, next: NextFunction) => {
    const redirect = res.redirect.bind(res);

    // SAFETY: Express overloads redirect(url) and redirect(status, url); both pass through.
    res.redirect = ((...args: [string] | [number, string]) => {
      const status = args.length === 2 ? args[0] : undefined;
      // Express's redirect overloads end with the URL in either supported argument tuple.
      let url = args.length === 2 ? args[1] : args[0];

      try {
        const target = new URL(url, issuerUrl);

        // The SDK's own parameter errors redirect before the provider has
        // allow-listed the callback; never send a browser to an unlisted one.
        if (target.origin !== issuerUrl.origin && !redirectUriAllowed(target.href, config.oauth.allowedRedirectHosts)) {
          res.status(400).send("Invalid redirect URI");

          return res;
        }

        if (!target.searchParams.has("iss")) {
          target.searchParams.set("iss", issuerUrl.href);
          url = target.href;
        }
      } catch {
        // Not a URL: leave the redirect unchanged.
      }

      return status === undefined ? redirect(url) : redirect(status, url);
    }) as Response["redirect"];

    next();
  });

  app.use(["/token", "/revoke"], express.urlencoded({ extended: false }));
  app.use(["/token", "/revoke"], (req, res, next) => {
    const credentials = oauthClientCredentialBodySchema.safeParse(req.body);

    if (!credentials.success) return next();

    const clientId = credentials.data.client_id;
    const submittedSecret = credentials.data.client_secret;

    if (!clientId || !submittedSecret) return next();

    const normalizedSecret = oauthProvider.normalizeClientSecret(clientId, submittedSecret);

    if (normalizedSecret === null) {
      res.status(400).json({ error: "invalid_client" });

      return;
    }

    if (!normalizedSecret) return next();

    req.body.client_secret = normalizedSecret;
    next();
  });
  app.use("/register", (req, res, next) => {
    if (req.method !== "POST") return next();

    const release = oauthProvider.reserveClientRegistration();

    if (release) {
      res.once("finish", release);
      res.once("close", release);

      return next();
    }

    logEvent(config.logging, "warn", "oauth_client_registration_limit", {
      clientCount: oauthProvider.registeredClientCount(),
      limit: config.oauth.maxRegisteredClients ?? 100,
      ip: requestIp(req, config.logging.trustProxy),
    });
    res.status(429).json({
      error: "too_many_requests",
      error_description: "The OAuth client registration limit has been reached",
    });
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "DevSpace",
    }),
  );

  app.options("/mcp-app-assets/{*asset}", (_req, res) => {
    setAssetHeaders(res);
    res.sendStatus(204);
  });

  const serveAsset = express.static(uiBuildDirectory(), {
    immutable: true,
    maxAge: "1y",
    fallthrough: false,
    setHeaders: setAssetHeaders,
  });

  // send reports a missing asset as a bare ENOENT; answer it as the 404 it is.
  app.use("/mcp-app-assets", (req, res, next) => {
    serveAsset(req, res, (error) => next(
      z.object({ code: z.literal("ENOENT") }).safeParse(error).success ? { status: 404 } : error,
    ));
  });

  if (config.uiEnabled) {
    app.use(WORKSPACE_WEB_PATH, createWorkspaceWebRouter({
      config,
      activity: workspaceActivity,
      workspaces,
    }));
  }

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, name: "devspace" });
  });

  app.all("/mcp", async (req, res) => {
    // SAFETY: The surrounding checks or construction already match this type.
    const requestId = res.locals.requestId as string | undefined;

    await new Promise<void>((resolve, reject) => {
      res.once("finish", resolve);
      res.once("close", resolve);
      bearerAuth(req, res, (error?: WireInput) => {
        if (error) reject(error);
        else resolve();
      });
    });

    // A client that disconnected mid-auth has nothing left to answer.
    if (res.headersSent || res.destroyed) return;

    if (!req.auth?.resource || !oauthProvider.isResourceAllowed(req.auth.resource)) {
      logEvent(config.logging, "warn", "auth_denied", {
        requestId,
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");

      return;
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      protocolVersion: req.header("mcp-protocol-version"),
      mcpMethod: req.header("mcp-method"),
      mcpName: req.header("mcp-name"),
      ...rpcRequestLogFields(req.body),
    });

    if (!normalizeCachedWorkspaceArgument(req.body)) {
      // SAFETY: The surrounding checks or construction already match this type.
      const body = req.body as JsonObject;

      if (!Object.hasOwn(body, "id")) {
        res.status(202).end();

        return;
      }

      const id = isJsonString(body.id) || isJsonNumber(body.id) ? body.id : null;
      sendJsonRpcError(res, 400, -32602, "Conflicting workspaceId and workspace_id arguments", id);

      return;
    }

    try {
      await mcpNodeHandler(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });

      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use((error: Error, _req: Request, res: Response, next: NextFunction) => {
    // SAFETY: createMcpApp assigns the request ID before installing the parser and routes.
    const requestId = res.locals.requestId as string | undefined;
    const status = bodyParserErrorStatus(error) ?? clientErrorStatus(error) ?? 500;

    logEvent(config.logging, "error", "http_request_error", {
      requestId,
      error: error instanceof Error ? error.stack ?? error.message : String(error),
    });

    if (res.headersSent) return next(error);

    res.status(status).json({ error: httpErrorLabel(status) });
  });

  let closePromise: Promise<void> | undefined;

  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      closePromise ??= (async () => {
        try {
          await mcpHandler.close();
        } catch (error) {
          logEvent(config.logging, "warn", "mcp_handler_close_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }

        await codeModeExecutions?.shutdown();
        await toolActivities.waitForIdle();
        workspaceActivity.close();
        await processSessions.shutdown();
        oauthProvider.close();
        workspaceStore.close?.();
      })();

      return closePromise;
    },
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);

  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, close, localAgentProviders } = createServer();

  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `devspace listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log("auth: oauth owner-token flow required");

    if (config.uiEnabled) {
      console.log(`workspace pages: ${workspaceWebUrl(config)} (sign in with the owner password)`);
    }

    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`asset logging: ${config.logging.assets ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy === true ? "enabled" : config.logging.trustProxy || "disabled"}`);

    const artifactDownloadStatus = !config.artifactsEnabled
      ? "disabled"
      : isArtifactDownloadSupportedPlatform()
        ? "enabled"
        : `unsupported on ${process.platform}`;

    console.log(`native artifact download: ${artifactDownloadStatus}`);
    console.log(`subagent providers: ${formatLocalAgentProviderStatusSummary(localAgentProviders)}`);
  });

  configureHttpServer(httpServer);

  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };

  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };

  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}
