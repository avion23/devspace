import * as z from "zod/v4";
import { jobSnapshotSchema } from "../core/job-types.js";
import {
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_OUTPUT_TAIL_LINES,
  MAX_EXTRACTED_ERROR_LINES,
  MAX_OUTPUT_MAX_BYTES,
  MAX_OUTPUT_TAIL_LINES,
} from "../core/output-budget.js";
import type { ServerConfig } from "../config.js";
import type { AgentReadPort, JobReadPort } from "../core/ports.js";
import { jsonValueSchema, optionalFields } from "../json-value.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { resolveCallerId } from "../process-sessions.js";
import { noSafeFields, planeToolLogger, structuredJsonResult } from "../tool-surfaces/shared.js";
import { workspaceIdDescription } from "../tool-surfaces/types.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import { LIST_DEPTH_BOUNDS, LIST_ENTRY_BOUNDS, listFilesTool } from "./fs-list.js";
import {
  MAX_SEARCH_GLOB_CHARS,
  MAX_SEARCH_LINE_CHARS,
  MAX_SEARCH_PATTERN_CHARS,
  SEARCH_MATCH_BOUNDS,
  searchFilesTool,
} from "./fs-search.js";
import { GIT_LOG_LIMIT_BOUNDS, GIT_READ_OPERATIONS, gitReadTool } from "./git-read.js";
import type { IntBounds } from "./shared.js";

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function jobHandleDescription(subagentsEnabled: boolean): string {
  const agentHandles = subagentsEnabled ? ", agt_... or agent:<request_id> (subagent), wfl_... (workflow)" : "";

  return `Job handle: exec_... (execute script), proc_<session_id> (background command)${agentHandles}.`;
}

const AGENT_ID_DESCRIPTION = "Subagent handle or id (agt_..., agent:<request_id>, or the bare request id).";

/** Context required to register internal read-plane Code Mode tools. */
export interface RegisterReadPlaneOptions {
  target: McpRegistrationTarget;
  /** Logs one `tool_call` event per inner tool call. Omitted by callers that run the tools unlogged. */
  config?: ServerConfig;
  workspaces: WorkspaceRegistry;
  jobs: JobReadPort;
  agents?: AgentReadPort;
}

/** Optional integer option whose schema range and documented default come from the tool's own bounds. */
function boundedIntSchema(bounds: IntBounds, meaning: string) {
  return z.number().int().min(bounds.min).max(bounds.max).optional()
    .describe(`${meaning} (${bounds.min}-${bounds.max}, default ${bounds.fallback}).`);
}

/**
 * Registers strictly read-only inspection tools onto the internal Code Mode registry.
 * Every tool carries `readOnlyHint: true`, which is what admits it to the approval-free
 * `query` plane. Descriptions are model-facing: they become doc comments in the
 * `tools.*` signatures returned by `open_workspace`.
 */
export function registerReadPlaneTools({
  target,
  config,
  workspaces,
  jobs,
  agents,
}: RegisterReadPlaneOptions): void {
  const logged = planeToolLogger(config);
  const subagentsEnabled = Boolean(agents?.isEnabled());
  const handleDescription = jobHandleDescription(subagentsEnabled);

  target.registerTool(
    "list",
    {
      title: "List workspace files",
      description:
        "List files and directories under a workspace directory as sorted relative paths; directories end with '/'. Skips .git, node_modules and, unless include_hidden is set, dot-entries. truncated: true means max_entries was reached and the deepest levels were dropped first; narrow path or raise max_entries.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z.string().optional().describe("Workspace-relative directory. Defaults to the workspace root."),
        max_depth: boundedIntSchema(LIST_DEPTH_BOUNDS, "Directory levels to descend; 1 lists only direct children"),
        max_entries: boundedIntSchema(LIST_ENTRY_BOUNDS, "Maximum entries returned"),
        include_hidden: z.boolean().optional().describe("Also list dot-files and dot-directories (never .git). Defaults to false."),
      },
      outputSchema: {
        root: z.string().describe("Listed directory relative to the workspace root; entries are relative to it."),
        entries: z.array(z.string()),
        truncated: z.boolean(),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("list", ({ path }) => ({ path }), async ({ workspace_id, path, max_depth, max_entries, include_hidden }, { signal }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const listed = await listFilesTool(workspace, workspaces, {
        ...optionalFields(path !== undefined ? { path } : undefined),
        ...optionalFields(max_depth !== undefined ? { maxDepth: max_depth } : undefined),
        ...optionalFields(max_entries !== undefined ? { maxEntries: max_entries } : undefined),
        ...optionalFields(include_hidden !== undefined ? { includeHidden: include_hidden } : undefined),
      }, signal);

      return structuredJsonResult({
        root: listed.root,
        entries: listed.entries,
        truncated: listed.truncated,
      });
    }),
  );

  target.registerTool(
    "search",
    {
      title: "Search workspace files",
      description:
        `Search file contents and return matching lines as { path, line, text }, with text cut at ${MAX_SEARCH_LINE_CHARS} characters. Skips hidden and binary files, and gitignored files when engine is rg. truncated: true means more than max_matches lines matched; narrow path, glob or pattern.`,
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        pattern: z.string().min(1).max(MAX_SEARCH_PATTERN_CHARS)
          .describe("Regular expression, or exact text when literal is true. Do not use lookaround or backreferences: ripgrep rejects them."),
        path: z.string().optional().describe("Workspace-relative directory or file to search. Defaults to the workspace root."),
        glob: z.string().min(1).max(MAX_SEARCH_GLOB_CHARS).optional()
          .describe("File filter such as '*.ts' or 'src/**/*.test.ts'; prefix with '!' to exclude."),
        literal: z.boolean().optional().describe("Match pattern as exact text instead of a regular expression. Defaults to false."),
        case_sensitive: z.boolean().optional().describe("Defaults to true; set false to ignore case."),
        max_matches: boundedIntSchema(SEARCH_MATCH_BOUNDS, "Maximum matching lines returned"),
      },
      outputSchema: {
        matches: z.array(z.object({
          path: z.string(),
          line: z.number().int(),
          text: z.string(),
        })),
        truncated: z.boolean(),
        engine: z.enum(["rg", "node"]).describe("rg is ripgrep; node is the slower built-in fallback used when ripgrep is not installed."),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("search", ({ path }) => ({ path }), async ({ workspace_id, pattern, path, glob, literal, case_sensitive, max_matches }, { signal }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const searched = await searchFilesTool(workspace, workspaces, {
        pattern,
        ...optionalFields(path !== undefined ? { path } : undefined),
        ...optionalFields(glob !== undefined ? { glob } : undefined),
        ...optionalFields(literal !== undefined ? { literal } : undefined),
        ...optionalFields(case_sensitive !== undefined ? { caseSensitive: case_sensitive } : undefined),
        ...optionalFields(max_matches !== undefined ? { maxMatches: max_matches } : undefined),
      }, signal);

      return structuredJsonResult({
        matches: searched.matches.map((entry) => ({
          path: entry.path,
          line: entry.line,
          text: entry.text,
        })),
        truncated: searched.truncated,
        engine: searched.engine,
      });
    }),
  );

  target.registerTool(
    "git_read",
    {
      title: "Inspect git state",
      description:
        `Inspect git state without changing it. output is capped at ${DEFAULT_OUTPUT_MAX_BYTES} bytes with head and tail kept; when truncated is true, narrow with path or set stat_only.`,
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        op: z.enum(GIT_READ_OPERATIONS)
          .describe("status (short, with branch), diff (unstaged changes; with ref, the working tree against that commit, or the two ends of a range), log (one line per commit: short hash and subject), branch (local and remote), show (one commit with its patch, or a file's content at a commit), or worktree_list."),
        ref: z.string().optional().describe("Commit, branch, tag or range such as main..HEAD, for diff, log and show. Defaults to HEAD for show, where <commit>:<path> such as HEAD~1:src/app.ts returns that file's content at the commit."),
        path: z.string().optional().describe("Workspace-relative file or directory that limits status, diff, log and show to changes under it."),
        staged: z.boolean().optional().describe("diff only: staged changes against HEAD (or against ref) instead of unstaged ones."),
        limit: boundedIntSchema(GIT_LOG_LIMIT_BOUNDS, "log only: number of commits"),
        stat_only: z.boolean().optional().describe("diff, log and show: per-file change summary instead of the full patch."),
      },
      outputSchema: {
        op: z.enum(GIT_READ_OPERATIONS),
        output: z.string(),
        truncated: z.boolean(),
        total_bytes: z.number().int().describe("UTF-8 size of the full git output before truncation."),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("git_read", ({ op, path }) => ({ op, path }), async ({ workspace_id, op, ref, path, staged, limit, stat_only }, { signal }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const inspected = await gitReadTool(workspace, workspaces, {
        op,
        ...optionalFields(ref !== undefined ? { ref } : undefined),
        ...optionalFields(path !== undefined ? { path } : undefined),
        ...optionalFields(staged !== undefined ? { staged } : undefined),
        ...optionalFields(limit !== undefined ? { limit } : undefined),
        ...optionalFields(stat_only !== undefined ? { statOnly: stat_only } : undefined),
      }, signal);

      return structuredJsonResult({
        op: inspected.op,
        output: inspected.output,
        truncated: inspected.truncated,
        total_bytes: inspected.totalBytes,
      });
    }),
  );

  target.registerTool(
    "job_list",
    {
      title: "List workspace jobs",
      description: subagentsEnabled
        ? "List your running and recently finished jobs in this workspace: execute scripts (exec_...) and background commands (proc_...). Set include_agents to add subagents and workflows."
        : "List your running and recently finished jobs in this workspace: execute scripts (exec_...) and background commands (proc_...).",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        ...optionalFields(subagentsEnabled
          ? { include_agents: z.boolean().optional().describe("Also list subagents and workflows. Defaults to false.") }
          : undefined),
      },
      outputSchema: {
        jobs: z.array(jobSnapshotSchema),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("job_list", noSafeFields, async ({ workspace_id, include_agents }, { authInfo }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const listed = await jobs.list(workspace, resolveCallerId(authInfo), { includeAgents: subagentsEnabled && include_agents === true });

      return structuredJsonResult({ jobs: listed });
    }),
  );

  target.registerTool(
    "job_status",
    {
      title: "Get job status",
      description:
        "Current state of one job, returned immediately. To block until a job finishes, call the wait tool once instead of looping over job_status.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe(handleDescription),
      },
      outputSchema: {
        job: jobSnapshotSchema,
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("job_status", ({ id }) => ({ id }), async ({ workspace_id, id }, { authInfo }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const job = await jobs.getStatus(workspace, id, resolveCallerId(authInfo));

      return structuredJsonResult({ job });
    }),
  );

  target.registerTool(
    "job_log",
    {
      title: "Read job logs",
      description: subagentsEnabled
        ? `Read a job's output: a script's console output, the tail of a command's log, a subagent's latest turn events, or a workflow summary. When the output exceeds max_bytes, text keeps the head and the last tail_lines lines. error_lines lists up to ${MAX_EXTRACTED_ERROR_LINES} error-looking lines found anywhere in the output that was read.`
        : `Read a job's output: a script's console output or the tail of a command's log. When the output exceeds max_bytes, text keeps the head and the last tail_lines lines. error_lines lists up to ${MAX_EXTRACTED_ERROR_LINES} error-looking lines found anywhere in the output that was read.`,
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe(handleDescription),
        max_bytes: z.number().int().min(1).max(MAX_OUTPUT_MAX_BYTES).optional()
          .describe(`UTF-8 byte budget for text (1-${MAX_OUTPUT_MAX_BYTES}, default ${DEFAULT_OUTPUT_MAX_BYTES}).`),
        tail_lines: z.number().int().min(0).max(MAX_OUTPUT_TAIL_LINES).optional()
          .describe(`Trailing lines kept when truncated (0-${MAX_OUTPUT_TAIL_LINES}, default ${DEFAULT_OUTPUT_TAIL_LINES}).`),
      },
      outputSchema: {
        id: z.string(),
        text: z.string(),
        total_bytes: z.number().int().describe("UTF-8 size of the whole output, including what text omits."),
        truncated: z.boolean(),
        error_lines: z.array(z.string()),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("job_log", ({ id }) => ({ id }), async ({ workspace_id, id, max_bytes, tail_lines }, { authInfo }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const budgeted = await jobs.readLog(workspace, id, resolveCallerId(authInfo), {
        ...optionalFields(max_bytes !== undefined ? { maxBytes: max_bytes } : undefined),
        ...optionalFields(tail_lines !== undefined ? { tailLines: tail_lines } : undefined),
      });

      return structuredJsonResult({
        id,
        text: budgeted.text,
        total_bytes: budgeted.totalBytes,
        truncated: budgeted.truncated,
        error_lines: budgeted.errorLines,
      });
    }),
  );

  if (!agents || !agents.isEnabled()) {
    return;
  }

  target.registerTool(
    "agent_targets",
    {
      title: "List subagent targets",
      description:
        "List the profiles and providers usable as the target of agent_run in this workspace, and why any others are unavailable.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
      },
      outputSchema: {
        enabled: z.boolean(),
        targets: z.array(z.object({
          name: z.string(),
          kind: z.enum(["profile", "provider"]),
          provider: z.string(),
          model: z.string().optional(),
          effort: z.string().optional(),
          description: z.string().optional(),
          note: z.string().optional(),
        })),
        unavailable: z.array(z.object({
          id: z.string(),
          reason: z.string(),
        })),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("agent_targets", noSafeFields, async ({ workspace_id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const catalog = agents.targets(workspace);

      return structuredJsonResult({
        enabled: catalog.enabled,
        targets: catalog.targets.map((entry) => ({ ...entry })),
        unavailable: catalog.unavailable.map((entry) => ({ ...entry })),
      });
    }),
  );

  target.registerTool(
    "agent_list",
    {
      title: "List subagents",
      description: "List this workspace's subagents with status, worktree, branch and latest response.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
      },
      outputSchema: {
        agents: z.array(jsonValueSchema),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("agent_list", noSafeFields, async ({ workspace_id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const listed = await agents.listNormalized(workspace);

      return structuredJsonResult({
        agents: listed.map((record) => ({ ...record })),
      });
    }),
  );

  target.registerTool(
    "agent_show",
    {
      title: "Show subagent state",
      description:
        "Current status and latest response of one subagent, returned immediately. To block until it finishes, call the wait tool with its handle.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe(AGENT_ID_DESCRIPTION),
      },
      outputSchema: {
        agent: jsonValueSchema,
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("agent_show", ({ id }) => ({ id }), async ({ workspace_id, id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const record = await agents.showNormalized(workspace, id);

      return structuredJsonResult({
        agent: { ...record },
      });
    }),
  );

  target.registerTool(
    "agent_events",
    {
      title: "Inspect subagent turn events",
      description:
        "Recorded events of one subagent turn: messages, tool calls and the outcome. Pass after_seq to read only events newer than the last seq you saw.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe(AGENT_ID_DESCRIPTION),
        turn_id: z.string().optional().describe("Turn to read. Defaults to the latest turn."),
        after_seq: z.number().int().min(0).optional().describe("Return only events with seq greater than this."),
      },
      outputSchema: {
        agent_id: z.string(),
        turn_id: z.string(),
        status: z.string(),
        events: z.array(jsonValueSchema),
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    logged("agent_events", ({ id }) => ({ id }), async ({ workspace_id, id, turn_id, after_seq }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const turned = await agents.events(workspace, id, {
        ...optionalFields(turn_id !== undefined ? { turnId: turn_id } : undefined),
        ...optionalFields(after_seq !== undefined ? { afterSeq: after_seq } : undefined),
      });

      return structuredJsonResult({
        agent_id: turned.agentId,
        turn_id: turned.turnId,
        status: turned.status,
        events: turned.events.map((event) => ({ ...event })),
      });
    }),
  );
}
