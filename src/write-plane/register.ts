import * as z from "zod/v4";
import { formatAgentHandle, formatWorkflowHandle } from "../core/handles.js";
import type { ServerConfig } from "../config.js";
import type { AgentWritePort } from "../core/ports.js";
import { jsonValueSchema, optionalFields } from "../json-value.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { planeToolLogger, structuredJsonResult } from "../tool-surfaces/shared.js";
import { workspaceIdDescription } from "../tool-surfaces/types.js";
import type { WorkspaceRegistry } from "../workspaces.js";

const WRITE_AGENT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const AGENT_ID_DESCRIPTION = "Subagent handle or id (agt_..., agent:<request_id>, or the bare request id).";
const HANDLE_OUTPUT_DESCRIPTION = "Pass to the wait tool to block until this finishes, or to cancel to stop it.";

const agentOutputSchema = {
  handle: z.string().describe(HANDLE_OUTPUT_DESCRIPTION),
  agent: jsonValueSchema,
};

const workflowOutputSchema = {
  handle: z.string().describe(HANDLE_OUTPUT_DESCRIPTION),
  workflow: jsonValueSchema,
};

/** Context required to register mutating subagent and workflow Code Mode tools. */
export interface RegisterWritePlaneOptions {
  target: McpRegistrationTarget;
  /** Logs one `tool_call` event per inner tool call. Omitted by callers that run the tools unlogged. */
  config?: ServerConfig;
  workspaces: WorkspaceRegistry;
  agents?: AgentWritePort;
}

/**
 * Registers mutating subagent and workflow dispatch tools onto the internal Code Mode
 * registry when subagents are enabled. None carries `readOnlyHint: true`, so they are
 * reachable only from `execute`. Descriptions are model-facing: they become doc comments
 * in the `tools.*` signatures returned by `open_workspace`.
 */
export function registerWritePlaneTools({
  target,
  config,
  workspaces,
  agents,
}: RegisterWritePlaneOptions): void {
  if (!agents || !agents.isEnabled()) {
    return;
  }

  const logged = planeToolLogger(config);

  target.registerTool(
    "agent_run",
    {
      title: "Start subagent",
      description:
        "Start a subagent and return at once with its handle; the subagent keeps running detached. Start every parallel subagent from the same execute script, and set worktree: true for subagents that edit files so their changes stay isolated. Afterwards block on the returned handles with one wait call.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        target: z.string().min(1).describe("Profile or provider name from agent_targets or open_workspace."),
        prompt: z.string().min(1)
          .describe("Complete, self-contained brief: the subagent sees none of this conversation. State the goal, the relevant paths, and what to report back."),
        model: z.string().optional().describe("Model override. Defaults to the target's model."),
        effort: z.string().optional().describe("Reasoning effort override. Defaults to the target's effort."),
        write_mode: z.enum(["read_only", "allowed", "full_access"]).optional()
          .describe("What the subagent may change: read_only (reads and searches only; use for review and research), allowed (default; may edit project files, sandboxed where the provider supports it), or full_access (no sandbox; only when the user explicitly asks)."),
        request_id: z.string().optional()
          .describe("Your own stable id for this run; the handle becomes agent:<request_id>. Letters, digits, '.', '_', ':' and '-' only; must not start with exec_, proc_, wfl_, wf_ or agent:."),
        worktree: z.union([
          z.boolean(),
          z.object({ branch: z.string().optional().describe("Branch name for the new worktree. Defaults to a generated name.") }),
        ]).optional().describe("Run in a new isolated git worktree branched from the committed HEAD; uncommitted changes are not copied, and nothing is merged back for you. Use true for any subagent that edits files while others run. Defaults to false."),
      },
      outputSchema: agentOutputSchema,
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    logged("agent_run", ({ target: agentTarget }) => ({ target: agentTarget }), async ({ workspace_id, target: agentTarget, prompt, model, effort, write_mode, request_id, worktree }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const record = await agents.runNormalized(workspace, {
        target: agentTarget,
        prompt,
        ...optionalFields(model !== undefined ? { model } : undefined),
        ...optionalFields(effort !== undefined ? { effort } : undefined),
        ...optionalFields(write_mode !== undefined ? { writeMode: write_mode } : undefined),
        ...optionalFields(request_id !== undefined ? { requestId: request_id } : undefined),
        ...optionalFields(worktree !== undefined ? { worktree } : undefined),
      });

      return structuredJsonResult({
        handle: formatAgentHandle(record.id),
        agent: { ...record },
      });
    }),
  );

  target.registerTool(
    "agent_continue",
    {
      title: "Continue subagent",
      description:
        "Send a follow-up prompt to a subagent that has finished its turn. Returns at once with the same handle; block on it with the wait tool.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe(AGENT_ID_DESCRIPTION),
        prompt: z.string().min(1).describe("Follow-up instruction; the subagent keeps its earlier context."),
        model: z.string().optional().describe("Model override for this turn."),
        effort: z.string().optional().describe("Reasoning effort override for this turn."),
        write_mode: z.enum(["read_only", "allowed", "full_access"]).optional()
          .describe("Lower the subagent's write authority for this turn; it can never be raised. Defaults to its current mode."),
      },
      outputSchema: agentOutputSchema,
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    logged("agent_continue", ({ id }) => ({ id }), async ({ workspace_id, id, prompt, model, effort, write_mode }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const record = await agents.continueNormalized(workspace, {
        agentId: id,
        prompt,
        ...optionalFields(model !== undefined ? { model } : undefined),
        ...optionalFields(effort !== undefined ? { effort } : undefined),
        ...optionalFields(write_mode !== undefined ? { writeMode: write_mode } : undefined),
      });

      return structuredJsonResult({
        handle: formatAgentHandle(record.id),
        agent: { ...record },
      });
    }),
  );

  target.registerTool(
    "agent_stop",
    {
      title: "Stop subagent",
      description: "Stop a subagent's running turn. Its worktree and earlier output are kept.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe(AGENT_ID_DESCRIPTION),
      },
      outputSchema: agentOutputSchema,
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    logged("agent_stop", ({ id }) => ({ id }), async ({ workspace_id, id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const record = await agents.stopNormalized(workspace, id);

      return structuredJsonResult({
        handle: formatAgentHandle(record.id),
        agent: { ...record },
      });
    }),
  );

  target.registerTool(
    "workflow_run",
    {
      title: "Run workflow",
      description:
        "Start a workflow script that coordinates several subagents, or resume an earlier run, and return at once with its handle. Give exactly one of source, name or resume. Block on the handle with the wait tool.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        source: z.string().optional().describe("Inline workflow script source."),
        name: z.string().optional().describe("Name of a workflow stored in the repository."),
        args: jsonValueSchema.optional().describe("JSON value passed to the workflow as its arguments."),
        resume: z.string().optional().describe("Handle of an earlier run (wfl_...) to resume."),
        write_mode: z.enum(["read_only", "allowed"]).optional()
          .describe("Highest write authority the workflow's subagents may use. Defaults to read_only."),
      },
      outputSchema: workflowOutputSchema,
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    logged("workflow_run", ({ resume }) => ({ id: resume }), async ({ workspace_id, source, name, args, resume, write_mode }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);

      const run = await agents.runWorkflowNormalized(workspace, {
        ...optionalFields(source !== undefined ? { source } : undefined),
        ...optionalFields(name !== undefined ? { name } : undefined),
        ...optionalFields(args !== undefined ? { args } : undefined),
        ...optionalFields(resume !== undefined ? { resume } : undefined),
        ...optionalFields(write_mode !== undefined ? { writeMode: write_mode } : undefined),
      });

      return structuredJsonResult({
        handle: formatWorkflowHandle(run.id),
        workflow: { ...run },
      });
    }),
  );

  target.registerTool(
    "workflow_cancel",
    {
      title: "Cancel workflow",
      description: "Cancel a running workflow and the subagents it started.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        id: z.string().min(1).describe("Workflow handle (wfl_...)."),
      },
      outputSchema: workflowOutputSchema,
      annotations: WRITE_AGENT_ANNOTATIONS,
    },
    logged("workflow_cancel", ({ id }) => ({ id }), async ({ workspace_id, id }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const run = await agents.cancelWorkflowNormalized(workspace, id);

      return structuredJsonResult({
        handle: formatWorkflowHandle(run.id),
        workflow: { ...run },
      });
    }),
  );
}
