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
import { LOCAL_CALLER_ID } from "../process-sessions.js";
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
export const BASH_TOOL_DEFAULT_TIMEOUT_SECONDS = 300;
export const BASH_TOOL_MAX_TIMEOUT_SECONDS = 900;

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

const CLAUDE_SHELL_DESCRIPTION = "Run a bash command in a workspace with the user's local permissions. Returns within 10 seconds with the output and exit status, or running=true and a session_id: poll it with write_stdin (send \\u0003 to cancel) instead of rerunning the command. The timeout is the execution deadline across all polls, not an HTTP wait.";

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
        logFailedToolResponse(
          config,
          {
            tool: toolNames.edit,
            workspaceId,
            path: input.path,
          },
          response.content,
          startedAt,
        );

        return response;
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
  const { server, config, workspaces, processSessions } = context;

  server.registerTool(
    toolNames.shell,
    {
      title: "Bash",
      description: CLAUDE_SHELL_DESCRIPTION,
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
          .positive()
          .max(BASH_TOOL_MAX_TIMEOUT_SECONDS)
          .optional()
          .describe(`Execution deadline in seconds, kept across write_stdin polls. Defaults to ${BASH_TOOL_DEFAULT_TIMEOUT_SECONDS}, max ${BASH_TOOL_MAX_TIMEOUT_SECONDS}.`),
      },
      outputSchema: processOutputSchema(),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, working_directory, command, timeout }, { authInfo }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workingDirectory = working_directory;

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
            callerId: authInfo?.clientId ?? LOCAL_CALLER_ID,
            command,
            cwd,
            workspaceRoot: workspace.root,
            timeoutSeconds: timeout ?? BASH_TOOL_DEFAULT_TIMEOUT_SECONDS,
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
      return exitedWithFailure
        ? { ...processToolResponse(snapshot), isError: true }
        : processToolResponse(snapshot);
    },
  );
}
