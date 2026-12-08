import * as z from "zod/v4";
import { formatAgentHandle } from "../core/handles.js";
import { isJsonValue, jsonValueSchema, optionalFields, type JsonObject } from "../json-value.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { resultOutputSchema, textBlock } from "../tool-surfaces/shared.js";
import { workspaceIdDescription } from "../tool-surfaces/types.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import {
  AgentBridge,
  normalizeAgentRecord,
  normalizeWorkflowRun,
} from "./agent-bridge.js";

const WRITE_AGENT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/** Context required to register mutating subagent and workflow Code Mode tools. */
export interface RegisterWritePlaneOptions {
  target: McpRegistrationTarget;
  workspaces: WorkspaceRegistry;
  agents?: AgentBridge;
}

function structuredWriteResult(payload: JsonObject) {
  return {
    content: [textBlock(JSON.stringify(payload))],
    structuredContent: {
      ...payload,
      result: JSON.stringify(payload),
    },
  };
}

/**
 * Registers mutating subagent and workflow dispatch tools onto the internal Code Mode
 * registry when subagents are enabled. These tools are excluded from the `query` plane.
 */
export function registerWritePlaneTools({
  target,
  workspaces,
  agents,
}: RegisterWritePlaneOptions): void {
  if (!agents || !agents.isEnabled()) {
    return;
  }

  target.registerTool(
    "agent_run",
    {
      title: "Start subagent",
      description: "Launch a detached bounded subagent in this workspace (optionally in an isolated worktree) and return its wait handle.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        target: z.string().min(1).describe("Profile or provider name from agent_targets."),
        prompt: z.string().min(1).describe("Self-contained brief for the subagent."),
        model: z.string().optional().describe("Optional model override."),
        effort: z.string().optional().describe("Optional reasoning effort override."),
        write_mode: z.enum(["read_only", "allowed", "full_access"]).optional().describe("Filesystem write policy for this subagent."),
        request_id: z.string().optional().describe("Optional idempotency key (cannot use reserved handle prefixes)."),
        worktree: z.union([
          z.boolean(),
          z.object({ branch: z.string().optional() }),
        ]).optional().describe("Create an isolated git worktree for parallel/mutating subagent edits."),
      },
      outputSchema: resultOutputSchema({
        handle: z.string(),
        agent: jsonValueSchema,
      }),
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    async ({ workspace_id, target: agentTarget, prompt, model, effort, write_mode, request_id, worktree }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const record = await agents.run(workspace, {
        target: agentTarget,
        prompt,
        ...optionalFields(model !== undefined ? { model } : undefined),
        ...optionalFields(effort !== undefined ? { effort } : undefined),
        ...optionalFields(write_mode !== undefined ? { writeMode: write_mode } : undefined),
        ...optionalFields(request_id !== undefined ? { requestId: request_id } : undefined),
        ...optionalFields(worktree !== undefined ? { worktree } : undefined),
      });

      return structuredWriteResult({
        handle: formatAgentHandle(record.id),
        agent: { ...normalizeAgentRecord(record) },
      });
    },
  );

  target.registerTool(
    "agent_continue",
    {
      title: "Continue subagent",
      description: "Send a follow-up turn to an existing subagent in this workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Subagent id or `agent:` handle."),
        prompt: z.string().min(1).describe("Follow-up instruction."),
        model: z.string().optional().describe("Optional model override."),
        effort: z.string().optional().describe("Optional reasoning effort override."),
        write_mode: z.enum(["read_only", "allowed", "full_access"]).optional().describe("Optional narrowed write mode."),
      },
      outputSchema: resultOutputSchema({
        handle: z.string(),
        agent: jsonValueSchema,
      }),
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    async ({ workspace_id, id, prompt, model, effort, write_mode }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const record = await agents.continue(workspace, {
        agentId: id,
        prompt,
        ...optionalFields(model !== undefined ? { model } : undefined),
        ...optionalFields(effort !== undefined ? { effort } : undefined),
        ...optionalFields(write_mode !== undefined ? { writeMode: write_mode } : undefined),
      });

      return structuredWriteResult({
        handle: formatAgentHandle(record.id),
        agent: { ...normalizeAgentRecord(record) },
      });
    },
  );

  target.registerTool(
    "agent_stop",
    {
      title: "Stop subagent",
      description: "Stop an active subagent turn in this workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Subagent id or `agent:` handle."),
      },
      outputSchema: resultOutputSchema({
        handle: z.string(),
        agent: jsonValueSchema,
      }),
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    async ({ workspace_id, id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const record = await agents.stop(workspace, id);

      return structuredWriteResult({
        handle: formatAgentHandle(record.id),
        agent: { ...normalizeAgentRecord(record) },
      });
    },
  );

  target.registerTool(
    "workflow_run",
    {
      title: "Run workflow",
      description: "Start or resume a detached DevSpace JavaScript workflow orchestrating multiple subagents.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        source: z.string().optional().describe("Inline workflow script source."),
        name: z.string().optional().describe("Named repository workflow."),
        args: jsonValueSchema.optional().describe("JSON arguments passed to the workflow."),
        resume: z.string().optional().describe("Previous workflow run ID to resume."),
        write_mode: z.enum(["read_only", "allowed"]).optional().describe("Workflow write authority."),
      },
      outputSchema: resultOutputSchema({
        handle: z.string(),
        workflow: jsonValueSchema,
      }),
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    async ({ workspace_id, source, name, args, resume, write_mode }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const run = await agents.runWorkflow(workspace, {
        ...optionalFields(source !== undefined ? { source } : undefined),
        ...optionalFields(name !== undefined ? { name } : undefined),
        ...optionalFields(args !== undefined && isJsonValue(args) ? { args } : undefined),
        ...optionalFields(resume !== undefined ? { resume } : undefined),
        ...optionalFields(write_mode !== undefined ? { writeMode: write_mode } : undefined),
      });

      return structuredWriteResult({
        handle: run.id,
        workflow: { ...normalizeWorkflowRun(run) },
      });
    },
  );

  target.registerTool(
    "workflow_cancel",
    {
      title: "Cancel workflow",
      description: "Cancel a running workflow and any active child subagents.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Workflow handle (`wfl_...`)."),
      },
      outputSchema: resultOutputSchema({
        handle: z.string(),
        workflow: jsonValueSchema,
      }),
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    async ({ workspace_id, id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const run = await agents.cancelWorkflow(workspace, id);

      return structuredWriteResult({
        handle: run.id,
        workflow: { ...normalizeWorkflowRun(run) },
      });
    },
  );
}
