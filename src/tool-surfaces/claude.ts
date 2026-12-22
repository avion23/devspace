import * as z from "zod/v4";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import {
  editFileTool,
  writeFileTool,
} from "../pi-tools.js";
import {
  processLogFields,
  processOutputSchema,
  processToolResponse,
  registerProcessTools,
} from "./codex.js";
import { resolveCallerId } from "../process-sessions.js";
import {
  EDIT_TOOL_ANNOTATIONS,
  SHELL_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  toolNames,
  workspaceIdDescription,
  type ToolInstructionContext,
  type ToolRegistrationContext,
} from "./types.js";
import {
  contentText,
  countDiffStats,
  logFailedToolResponse,
  logToolCall,
  resultOutputSchema,
  runLoggedToolOperation,
  textBlock,
} from "./shared.js";

// Seconds. The deadline is enforced by the process session across polls, so
// it can exceed any HTTP or host tool-call timeout.
export const BASH_TOOL_DEFAULT_TIMEOUT_SECONDS = 900;
export const BASH_TOOL_MAX_TIMEOUT_SECONDS = 3_600;

const CLAUDE_INSTRUCTIONS = `Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope.`;

export function claudeInstructions({
  agents,
  skills,
}: ToolInstructionContext): string {
  return `${agents}${skills}${CLAUDE_INSTRUCTIONS}`;
}

export function registerClaudeTools(context: ToolRegistrationContext): void {
  registerClaudeMutationTools(context);
  registerShellTool(context);
  registerProcessTools(context);
}

function registerClaudeMutationTools(context: ToolRegistrationContext): void {
  const { server, config, workspaces } = context;

  server.registerTool(
    toolNames.write,
    {
      title: "Write file",
      description: "Create or completely overwrite a file in a workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema(),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, ...input }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workspace = await workspaces.getWorkspace(workspaceId);
      const path = await workspaces.resolvePath(workspace, input.path);
      const response = await writeFileTool({ ...input, path }, { cwd: workspace.root });

      if (response.isError) {
        logFailedToolResponse(
          config,
          {
            tool: toolNames.write,
            workspaceId,
            path: input.path,
          },
          response.content,
          startedAt,
        );

        return response;
      }

      logToolCall(config, {
        tool: toolNames.write,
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

  server.registerTool(
    toolNames.edit,
    {
      title: "Edit file",
      description:
        "Edit one file in a workspace by replacing exact text blocks. Each old_text must match a unique, non-overlapping region of the original file.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z
          .string()
          .describe("File path to edit, relative to the workspace root."),
        edits: z
          .array(
            z.object({
              old_text: z
                .string()
                .describe(
                  "Exact text to replace. Must match uniquely in the original file.",
                ),
              new_text: z.string().describe("Replacement text."),
            }),
          )
          .min(1),
      },
      outputSchema: resultOutputSchema({
        status: z.literal("applied"),
      }),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, edits, ...input }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workspace = await workspaces.getWorkspace(workspaceId);
      const path = await workspaces.resolvePath(workspace, input.path);

      const response = await editFileTool({
        ...input,
        path,
        edits: edits.map(({ old_text, new_text }) => ({
          oldText: old_text,
          newText: new_text,
        })),
      }, { cwd: workspace.root });

      if (response.isError) {
        const content = response.content.map((block) => (
          block.type === "text"
            ? {
              ...block,
              text: block.text
                .replace(/\bThe oldText must match\b/g, "The old_text must match")
                .replace(/\bThe old text must match\b/g, "The old_text must match")
                .replace(/\bThe newText must\b/g, "The new_text must")
                .replace(/\bFound (\d+) occurrences of oldText\b/g, "Found $1 occurrences of old_text")
                .replace(/\bEach oldText must be unique\b/g, "Each old_text must be unique")
                .replace(/\bedits\[(\d+)\]\.oldText must not be empty\b/g, "edits[$1].old_text must not be empty")
                .replace(/^oldText must not be empty\b/g, "old_text must not be empty"),
            }
            : block
        ));

        const rewrittenResponse = { ...response, content };

        logFailedToolResponse(
          config,
          {
            tool: toolNames.edit,
            workspaceId,
            path: input.path,
          },
          rewrittenResponse.content,
          startedAt,
        );

        return rewrittenResponse;
      }

      const stats = countDiffStats(
        response.details?.patch ?? response.details?.diff,
      );

      const editResultText = `Edited ${input.path} (+${stats.additions} -${stats.removals}).`;
      const editContent = [textBlock(editResultText)];
      logToolCall(config, {
        tool: toolNames.edit,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: editContent,
        structuredContent: {
          status: "applied",
          result: contentText(editContent),
        },
      };
    },
  );
}

function registerShellTool(context: ToolRegistrationContext): void {
  const { server, config, workspaces, processSessions, inCodeMode = false } = context;
  const maxYieldMs = inCodeMode ? config.processes.maxScriptMs : config.processes.maxYieldMs;
  const defaultExecSeconds = Math.round(config.processes.defaultExecYieldMs / 1_000);
  const maxYieldSeconds = Math.round(maxYieldMs / 1_000);
  const defaultTimeoutSeconds = config.processes.defaultCommandTimeoutSeconds;
  const maxTimeoutSeconds = config.processes.maxCommandTimeoutSeconds;

  const description = inCodeMode
    ? "Run a bash command in a workspace with the user's local permissions. It blocks until the command exits (up to timeout) unless yield_time_ms is set. Pass yield_time_ms (for example 0) only for a background or interactive process: it returns a session_id, so return the handle proc_<session_id> from the script, then block on it with wait and read its output with tools.job_log from query, neither of which needs approval."
    : `Run a bash command in a workspace with the user's local permissions. Returns within ${defaultExecSeconds} seconds by default (max ${maxYieldSeconds} seconds via yield_time_ms) with the output and exit status, or running=true and a session_id: poll it with write_stdin (send \\u0003 to cancel) instead of rerunning the command. The timeout is the execution deadline across all polls, not an HTTP wait.`;

  server.registerTool(
    toolNames.shell,
    {
      title: "Bash",
      description,
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        command: z
          .string()
          .describe("Shell command to execute."),
        working_directory: z
          .string()
          .optional()
          .describe(
            "Optional working directory relative to the workspace root. Defaults to the workspace root.",
          ),
        timeout: z
          .number()
          .positive("timeout must be a positive number of seconds")
          .max(
            maxTimeoutSeconds,
            `timeout is in seconds (max ${maxTimeoutSeconds}; pass seconds, not milliseconds)`,
          )
          .optional()
          .describe(
            inCodeMode
              ? `Execution deadline in seconds (NOT milliseconds). Defaults to ${defaultTimeoutSeconds}, max ${maxTimeoutSeconds}.`
              : `Execution deadline in seconds (NOT milliseconds), kept across write_stdin polls. Defaults to ${defaultTimeoutSeconds}, max ${maxTimeoutSeconds}.`,
          ),
        yield_time_ms: z
          .number()
          .int()
          .min(0)
          .max(maxYieldMs)
          .optional()
          .describe(
            inCodeMode
              ? `Optional milliseconds to wait before returning a running session. Omit to wait synchronously until completion (max ${maxYieldMs}).`
              : `Milliseconds to wait before returning a running session. Defaults to ${config.processes.defaultExecYieldMs}, maximum ${maxYieldMs}.`,
          ),
      },
      outputSchema: processOutputSchema({ inCodeMode }),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, working_directory, command, timeout, yield_time_ms }, { authInfo }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workingDirectory = working_directory;
      const yieldTimeMs = yield_time_ms;

      const snapshot = await runLoggedToolOperation(
        config,
        {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command,
          commandLength: command.length,
        },
        startedAt,
        async () => {
          const workspace = await workspaces.getWorkspace(workspaceId);
          const cwd = await workspaces.resolveWorkingDirectory(workspace, workingDirectory);

          return processSessions.start({
            workspaceId,
            callerId: resolveCallerId(authInfo),
            command,
            cwd,
            workspaceRoot: workspace.root,
            yieldTimeMs,
            timeoutSeconds: timeout ?? defaultTimeoutSeconds,
            errorOnFailure: true,
            // The tool is named bash: run bash, not the user's login $SHELL.
            shellConfig: getShellConfig(),
          });
        },
        processLogFields,
      );

      const exitedWithFailure = !snapshot.running
        && (snapshot.timedOut || snapshot.signal !== undefined || snapshot.exitCode !== 0);

      // Like a blocking bash call, a failed command is a tool error; its output stays in the result.
      const response = processToolResponse(snapshot, { inCodeMode });

      return exitedWithFailure ? { ...response, isError: true } : response;
    },
  );
}
