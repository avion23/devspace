import * as z from "zod/v4";
import { jobSnapshotSchema } from "../core/job-types.js";
import { jsonValueSchema, optionalFields, type JsonObject } from "../json-value.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { LOCAL_CALLER_ID } from "../process-sessions.js";
import type { JobCoordinator } from "../runtime/job-coordinator.js";
import { resultOutputSchema, textBlock } from "../tool-surfaces/shared.js";
import { workspaceIdDescription } from "../tool-surfaces/types.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import { normalizeAgentRecord, type AgentBridge } from "../write-plane/agent-bridge.js";
import { listFilesTool } from "./fs-list.js";
import { searchFilesTool } from "./fs-search.js";
import { GIT_READ_OPERATIONS, gitReadTool } from "./git-read.js";

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Context required to register internal read-plane Code Mode tools. */
export interface RegisterReadPlaneOptions {
  target: McpRegistrationTarget;
  workspaces: WorkspaceRegistry;
  jobs: JobCoordinator;
  agents?: AgentBridge;
}

function structuredToolResult(payload: JsonObject) {
  return {
    content: [textBlock(JSON.stringify(payload))],
    structuredContent: {
      ...payload,
      result: JSON.stringify(payload),
    },
  };
}

/**
 * Registers strictly read-only inspection tools onto the internal Code Mode registry.
 * Every tool carries `readOnlyHint: true` so `CodeModeRegistry.queryTools` exposes them
 * inside the permission-free `query` plane.
 */
export function registerReadPlaneTools({
  target,
  workspaces,
  jobs,
  agents,
}: RegisterReadPlaneOptions): void {
  target.registerTool(
    "list",
    {
      title: "List workspace files",
      description: "List root-contained files and directories inside a workspace cleanly and deterministically.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z.string().optional().describe("Relative directory path inside the workspace. Defaults to '.'."),
        max_depth: z.number().int().min(1).max(10).optional().describe("Maximum traversal depth (1-10, default 4)."),
        max_entries: z.number().int().min(1).max(2000).optional().describe("Maximum returned entries (1-2000, default 300)."),
        include_hidden: z.boolean().optional().describe("Include dot-files and dot-directories (excluding .git)."),
      },
      outputSchema: resultOutputSchema({
        root: z.string(),
        entries: z.array(z.string()),
        truncated: z.boolean(),
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, path, max_depth, max_entries, include_hidden }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const listed = await listFilesTool(workspace, workspaces, {
        ...optionalFields(path !== undefined ? { path } : undefined),
        ...optionalFields(max_depth !== undefined ? { maxDepth: max_depth } : undefined),
        ...optionalFields(max_entries !== undefined ? { maxEntries: max_entries } : undefined),
        ...optionalFields(include_hidden !== undefined ? { includeHidden: include_hidden } : undefined),
      });

      return structuredToolResult({
        root: listed.root,
        entries: listed.entries,
        truncated: listed.truncated,
      });
    },
  );

  target.registerTool(
    "search",
    {
      title: "Search workspace files",
      description: "Search file contents inside a workspace with root containment and bounded output.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        pattern: z.string().min(1).describe("Regex or literal text pattern to search for."),
        path: z.string().optional().describe("Optional relative subdirectory or file to search within."),
        glob: z.string().optional().describe("Optional filename glob filter (for example '*.ts')."),
        literal: z.boolean().optional().describe("Treat pattern as a literal string instead of regex."),
        case_sensitive: z.boolean().optional().describe("Enable case-sensitive matching."),
        max_matches: z.number().int().min(1).max(500).optional().describe("Maximum matches to return (1-500, default 100)."),
      },
      outputSchema: resultOutputSchema({
        matches: z.array(z.object({
          path: z.string(),
          line: z.number().int(),
          text: z.string(),
        })),
        truncated: z.boolean(),
        engine: z.enum(["rg", "node"]),
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, pattern, path, glob, literal, case_sensitive, max_matches }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const searched = await searchFilesTool(workspace, workspaces, {
        pattern,
        ...optionalFields(path !== undefined ? { path } : undefined),
        ...optionalFields(glob !== undefined ? { glob } : undefined),
        ...optionalFields(literal !== undefined ? { literal } : undefined),
        ...optionalFields(case_sensitive !== undefined ? { caseSensitive: case_sensitive } : undefined),
        ...optionalFields(max_matches !== undefined ? { maxMatches: max_matches } : undefined),
      });

      return structuredToolResult({
        matches: searched.matches.map((entry) => ({
          path: entry.path,
          line: entry.line,
          text: entry.text,
        })),
        truncated: searched.truncated,
        engine: searched.engine,
      });
    },
  );

  target.registerTool(
    "git_read",
    {
      title: "Inspect git state",
      description: "Run a read-only git inspection command (`status`, `diff`, `log`, `branch`, `show`, or `worktree_list`).",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        op: z.enum(GIT_READ_OPERATIONS).describe("Read-only git operation to perform."),
        ref: z.string().optional().describe("Optional git ref, range, or commit for diff/log/show."),
        path: z.string().optional().describe("Optional workspace-relative pathspec filter."),
        staged: z.boolean().optional().describe("Inspect staged index changes (`--cached`) on diff."),
        limit: z.number().int().min(1).max(200).optional().describe("Maximum log commits (1-200, default 25)."),
        stat_only: z.boolean().optional().describe("Show diffstat summary instead of full patch."),
      },
      outputSchema: resultOutputSchema({
        op: z.enum(GIT_READ_OPERATIONS),
        output: z.string(),
        truncated: z.boolean(),
        total_bytes: z.number().int(),
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, op, ref, path, staged, limit, stat_only }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const inspected = await gitReadTool(workspace, workspaces, {
        op,
        ...optionalFields(ref !== undefined ? { ref } : undefined),
        ...optionalFields(path !== undefined ? { path } : undefined),
        ...optionalFields(staged !== undefined ? { staged } : undefined),
        ...optionalFields(limit !== undefined ? { limit } : undefined),
        ...optionalFields(stat_only !== undefined ? { statOnly: stat_only } : undefined),
      });

      return structuredToolResult({
        op: inspected.op,
        output: inspected.output,
        truncated: inspected.truncated,
        total_bytes: inspected.totalBytes,
      });
    },
  );

  target.registerTool(
    "job_list",
    {
      title: "List workspace jobs",
      description: "List active and recently retained executions, process sessions, and optionally subagents/workflows for this caller.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        include_agents: z.boolean().optional().describe("Include persisted subagents and workflows from agentd."),
      },
      outputSchema: resultOutputSchema({
        jobs: z.array(jobSnapshotSchema),
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, include_agents }, { authInfo }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const callerId = authInfo?.clientId ?? LOCAL_CALLER_ID;
      const listed = await jobs.list(workspace, callerId, { includeAgents: include_agents });

      return structuredToolResult({ jobs: listed });
    },
  );

  target.registerTool(
    "job_status",
    {
      title: "Get job status",
      description: "Inspect the normalized status of an `exec_`, `proc_`, `agt_`/`agent:`, or `wfl_` job handle.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Job handle (`exec_...`, `proc_...`, `agt_...`, `agent:...`, or `wfl_...`)."),
      },
      outputSchema: resultOutputSchema({
        job: jobSnapshotSchema,
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, id }, { authInfo }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const callerId = authInfo?.clientId ?? LOCAL_CALLER_ID;
      const job = await jobs.getStatus(workspace, id, callerId);

      return structuredToolResult({ job });
    },
  );

  target.registerTool(
    "job_log",
    {
      title: "Read job logs",
      description: "Read UTF-8 byte-budgeted output logs and extracted error lines for a job handle.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Job handle (`exec_...`, `proc_...`, `agt_...`, `agent:...`, or `wfl_...`)."),
        max_bytes: z.number().int().positive().optional().describe("Optional UTF-8 byte cap (default 16384)."),
        tail_lines: z.number().int().positive().optional().describe("Optional trailing line budget when truncated (default 80)."),
      },
      outputSchema: resultOutputSchema({
        id: z.string(),
        text: z.string(),
        total_bytes: z.number().int(),
        truncated: z.boolean(),
        error_lines: z.array(z.string()),
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, id, max_bytes, tail_lines }, { authInfo }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const callerId = authInfo?.clientId ?? LOCAL_CALLER_ID;

      const budgeted = await jobs.readLog(workspace, id, callerId, {
        ...optionalFields(max_bytes !== undefined ? { maxBytes: max_bytes } : undefined),
        ...optionalFields(tail_lines !== undefined ? { tailLines: tail_lines } : undefined),
      });

      return structuredToolResult({
        id,
        text: budgeted.text,
        total_bytes: budgeted.totalBytes,
        truncated: budgeted.truncated,
        error_lines: budgeted.errorLines,
      });
    },
  );

  if (!agents || !agents.isEnabled()) {
    return;
  }

  target.registerTool(
    "agent_targets",
    {
      title: "List subagent targets",
      description: "Discover configured subagent profiles and available providers for this workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
      },
      outputSchema: resultOutputSchema({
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
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const catalog = agents.targets(workspace);

      return structuredToolResult({
        enabled: catalog.enabled,
        targets: catalog.targets.map((entry) => ({ ...entry })),
        unavailable: catalog.unavailable.map((entry) => ({ ...entry })),
      });
    },
  );

  target.registerTool(
    "agent_list",
    {
      title: "List subagents",
      description: "List subagent runs scoped to the current workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
      },
      outputSchema: resultOutputSchema({
        agents: z.array(jsonValueSchema),
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const listed = await agents.list(workspace);

      return structuredToolResult({
        agents: listed.map((record) => ({ ...normalizeAgentRecord(record) })),
      });
    },
  );

  target.registerTool(
    "agent_show",
    {
      title: "Show subagent state",
      description: "Inspect the latest status and response for one subagent in this workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Subagent id or `agent:` handle."),
      },
      outputSchema: resultOutputSchema({
        agent: jsonValueSchema,
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const record = await agents.show(workspace, id);

      return structuredToolResult({
        agent: { ...normalizeAgentRecord(record) },
      });
    },
  );

  target.registerTool(
    "agent_events",
    {
      title: "Inspect subagent turn events",
      description: "Read persisted turn events (messages, tool calls, outcomes) for one subagent.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Subagent id or `agent:` handle."),
        turn_id: z.string().optional().describe("Optional turn id (defaults to latest turn)."),
        after_seq: z.number().int().min(0).optional().describe("Optional sequence watermark to read events after."),
      },
      outputSchema: resultOutputSchema({
        agent_id: z.string(),
        turn_id: z.string(),
        status: z.string(),
        events: z.array(jsonValueSchema),
      }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, id, turn_id, after_seq }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const turned = await agents.events(workspace, id, {
        ...optionalFields(turn_id !== undefined ? { turnId: turn_id } : undefined),
        ...optionalFields(after_seq !== undefined ? { afterSeq: after_seq } : undefined),
      });

      return structuredToolResult({
        agent_id: turned.agentId,
        turn_id: turned.turnId,
        status: turned.status,
        events: turned.events.map((event) => ({ ...event })),
      });
    },
  );
}
