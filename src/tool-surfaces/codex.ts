import { optionalFields } from "../json-value.js";
import * as z from "zod/v4";
import { applyPatch } from "../apply-patch.js";
import { formatProcessHandle } from "../core/handles.js";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  resolveCallerId,
  type ProcessSnapshot,
} from "../process-sessions.js";
import {
  EDIT_TOOL_ANNOTATIONS,
  SHELL_TOOL_ANNOTATIONS,
  toolNames,
  workspaceIdDescription,
  type ToolLogFields,
  type ToolRegistrationContext,
} from "./types.js";
import {
  resultOutputSchema,
  runLoggedToolOperation,
  textBlock,
} from "./shared.js";

type CodexRegistration = (context: ToolRegistrationContext) => void;

const CODEX_INSTRUCTIONS = `Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope.`;

export function codexInstructions(): string {
  return CODEX_INSTRUCTIONS;
}

export function registerCodexTools(context: ToolRegistrationContext): void {
  for (const register of CODEX_REGISTRATIONS) {
    register(context);
  }
}

const CODEX_REGISTRATIONS: readonly CodexRegistration[] = [
  registerApplyPatchTool,
  registerProcessTools,
];

/** The surface a process tool is registered on, which decides how a running process is followed. */
export interface ProcessResponseOptions {
  /** True for a Code Mode script, which follows a running process through its job handle with wait and cancel. */
  inCodeMode: boolean;
}

/**
 * The job handle of a running process, for Code Mode only: no other surface has a tool that takes
 * it, and a process that already exited is no longer tracked as a session.
 */
function processJobId(snapshot: ProcessSnapshot, { inCodeMode }: ProcessResponseOptions): string | undefined {
  return inCodeMode && snapshot.sessionId !== undefined ? formatProcessHandle(snapshot.sessionId) : undefined;
}

function processStatus(snapshot: ProcessSnapshot, jobId: string | undefined): string {
  if (snapshot.running && jobId !== undefined) {
    return `Process running with job_id: ${jobId} (session ID ${snapshot.sessionId}). Return "${jobId}" from this script, then block on it with the read-only wait tool or read its output with tools.job_log from query, instead of looping write_stdin or sleep inside execute.`;
  }

  if (snapshot.running) return `Process running with session ID ${snapshot.sessionId}.`;

  if (snapshot.timedOut) return `Command timed out after ${snapshot.timeoutSeconds} seconds; its process group was stopped.`;

  if (snapshot.signal) return `Process exited after signal ${snapshot.signal}.`;

  return `Process exited with code ${snapshot.exitCode ?? "unknown"}.`;
}

function processResult(snapshot: ProcessSnapshot, jobId: string | undefined): string {
  const status = processStatus(snapshot, jobId);

  return snapshot.output
    ? `${snapshot.output.replace(/\n$/, "")}\n${status}`
    : status;
}

export function processOutputSchema({ inCodeMode }: ProcessResponseOptions): Parameters<typeof z.object>[0] {
  return resultOutputSchema({
    session_id: z.number().optional(),
    ...optionalFields(inCodeMode
      ? { job_id: z.string().optional().describe("Job handle (proc_<session_id>) of a process that is still running; pass it to wait or cancel.") }
      : undefined),
    running: z.boolean(),
    exit_code: z.number().int().optional(),
    signal: z.string().optional(),
    timed_out: z.boolean(),
    timeout_seconds: z.number().optional(),
    wall_time_ms: z.number().nonnegative(),
    output_truncated: z.boolean(),
  });
}

export function processToolResponse(snapshot: ProcessSnapshot, options: ProcessResponseOptions) {
  const jobId = processJobId(snapshot, options);
  const result = processResult(snapshot, jobId);
  const content = [textBlock(result)];

  return {
    content,
    structuredContent: {
      result,
      session_id: snapshot.sessionId,
      ...optionalFields(jobId !== undefined ? { job_id: jobId } : undefined),
      running: snapshot.running,
      exit_code: snapshot.exitCode,
      signal: snapshot.signal,
      timed_out: snapshot.timedOut,
      timeout_seconds: snapshot.timeoutSeconds,
      wall_time_ms: snapshot.wallTimeMs,
      output_truncated: snapshot.outputTruncated,
    },
  };
}

function registerApplyPatchTool(context: ToolRegistrationContext): void {
  const { server, config, workspaces } = context;

  server.registerTool(
    "apply_patch",
    {
      title: "Apply patch",
      description:
        "Apply one Codex-style patch to add, overwrite, update, delete, or move workspace files. Paths must be relative to the workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        patch: z
          .string()
          .describe(
            "Patch text enclosed by *** Begin Patch and *** End Patch markers.",
          ),
      },
      outputSchema: resultOutputSchema({
        additions: z.number(),
        removals: z.number(),
        files: z.array(
          z.object({
            path: z.string(),
            previous_path: z.string().optional(),
            operation: z.enum(["add", "update", "delete", "move"]),
          }),
        ),
      }),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, patch }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;

      const applied = await runLoggedToolOperation(
        config,
        { tool: "apply_patch", workspaceId },
        startedAt,
        async () => {
          const workspace = await workspaces.getWorkspace(workspaceId);

          return applyPatch(workspace.root, patch);
        },
      );

      const paths = applied.files.map((file) => file.path).join(", ");
      const result = `Applied patch to ${applied.files.length} file(s): ${paths}`;
      const content = [textBlock(result)];

      return {
        content,
        structuredContent: {
          result,
          additions: applied.additions,
          removals: applied.removals,
          files: applied.files.map(({ previousPath, ...file }) => ({
            ...file,
            previous_path: previousPath,
          })),
        },
      };
    },
  );
}

/** exec_command and write_stdin; every tool surface registers them for long-running work. */
export function registerProcessTools(context: ToolRegistrationContext): void {
  const { server, config, workspaces, processSessions, inCodeMode = false } = context;
  const maxYieldMs = inCodeMode ? config.processes.maxScriptMs : config.processes.maxYieldMs;
  const defaultExecYieldMs = config.processes.defaultExecYieldMs;
  const defaultPollYieldMs = config.processes.defaultPollYieldMs;

  server.registerTool(
    "exec_command",
    {
      title: "Execute command",
      description: inCodeMode
        ? "Run a shell command in a workspace with the user's local permissions. It blocks until the command exits unless yield_time_ms is set. Pass yield_time_ms (for example 0) only for a background or interactive process: it returns a session_id, so return the handle proc_<session_id> from the script, then block on it with wait and read its output with tools.job_log from query, neither of which needs approval."
        : "Run a shell command in a workspace with the user's local permissions. Returns the result when it exits during the yield window, otherwise returns a session_id for write_stdin.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        cmd: z.string().min(1).describe("Shell command to execute."),
        tty: z
          .boolean()
          .optional()
          .describe(
            "Allocate a pseudo-terminal for interactive commands. Defaults to false.",
          ),
        columns: z
          .number()
          .int()
          .min(1)
          .max(1_000)
          .optional()
          .describe("Initial PTY width. Defaults to 80."),
        rows: z
          .number()
          .int()
          .min(1)
          .max(1_000)
          .optional()
          .describe("Initial PTY height. Defaults to 24."),
        working_directory: z
          .string()
          .optional()
          .describe(
            "Working directory relative to the workspace root. Defaults to the workspace root.",
          ),
        yield_time_ms: z
          .number()
          .int()
          .min(0)
          .max(maxYieldMs)
          .optional()
          .describe(
            inCodeMode
              ? `Milliseconds to wait before returning a running session. Omit to wait synchronously until completion (max ${maxYieldMs}).`
              : `Milliseconds to wait before returning a running session. Defaults to ${defaultExecYieldMs}, maximum ${maxYieldMs}. Use write_stdin for work that runs longer.`,
          ),
        max_output_tokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe(`Approximate output token budget. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS}; truncated output names the log file that holds all of it.`),
      },
      outputSchema: processOutputSchema({ inCodeMode }),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({
      workspace_id,
      cmd,
      tty,
      columns,
      rows,
      working_directory,
      yield_time_ms,
      max_output_tokens,
    }, { authInfo }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workingDirectory = working_directory;
      const yieldTimeMs = yield_time_ms;
      const maxOutputTokens = max_output_tokens;

      const snapshot = await runLoggedToolOperation(
        config,
        {
          tool: "exec_command",
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: cmd,
          commandLength: cmd.length,
        },
        startedAt,
        async () => {
          const workspace = await workspaces.getWorkspace(workspaceId);

          const cwd = await workspaces.resolveWorkingDirectory(
            workspace,
            workingDirectory,
          );

          return processSessions.start({
            workspaceId,
            callerId: resolveCallerId(authInfo),
            command: cmd,
            cwd,
            workspaceRoot: workspace.root,
            tty,
            columns,
            rows,
            yieldTimeMs,
            maxOutputTokens,
          });
        },
        processLogFields,
      );

      return processToolResponse(snapshot, { inCodeMode });
    },
  );

  server.registerTool(
    "write_stdin",
    {
      title: "Write to process",
      description: inCodeMode
        ? "Write characters to a process returned by exec_command or bash, or poll it from the same script by omitting chars. Pass \\u0003 to send Ctrl-C; the process group is killed if it outlives a short grace. From a later call, block on proc_<session_id> with wait and read its output with tools.job_log from query instead of polling here through another execute."
        : "Poll or write characters to a process returned by exec_command or bash. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C; the process group is killed if it outlives a short grace.",
      inputSchema: {
        workspace_id: z
          .string()
          .describe("Workspace identifier used to start the process."),
        session_id: z
          .number()
          .describe("Process session identifier returned by exec_command or bash."),
        chars: z
          .string()
          .optional()
          .describe(
            "Characters to write. Omit or pass an empty string to poll.",
          ),
        columns: z
          .number()
          .int()
          .min(1)
          .max(1_000)
          .optional()
          .describe("Resize a PTY to this width."),
        rows: z
          .number()
          .int()
          .min(1)
          .max(1_000)
          .optional()
          .describe("Resize a PTY to this height."),
        yield_time_ms: z
          .number()
          .int()
          .min(0)
          .max(maxYieldMs)
          .optional()
          .describe(
            inCodeMode
              ? `Milliseconds to wait for process output or completion. Omit to wait synchronously until exit when polling, or 250 for interactive writes (max ${maxYieldMs}).`
              : `Milliseconds to wait for process output or completion. Maximum ${maxYieldMs}; polling defaults to ${defaultPollYieldMs} and interactive writes to 250.`,
          ),
        max_output_tokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe(`Approximate output token budget. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS}; truncated output names the log file that holds all of it.`),
      },
      outputSchema: processOutputSchema({ inCodeMode }),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({
      workspace_id,
      session_id,
      chars,
      columns,
      rows,
      yield_time_ms,
      max_output_tokens,
    }, { authInfo }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const sessionId = session_id;
      const yieldTimeMs = yield_time_ms;
      const maxOutputTokens = max_output_tokens;

      const snapshot = await runLoggedToolOperation(
        config,
        { tool: "write_stdin", workspaceId },
        startedAt,
        async () => {
          await workspaces.getWorkspace(workspaceId);

          return processSessions.write({
            workspaceId,
            callerId: resolveCallerId(authInfo),
            sessionId,
            chars,
            columns,
            rows,
            yieldTimeMs,
            maxOutputTokens,
          });
        },
        processLogFields,
      );

      const exitedWithFailure = snapshot.errorOnFailure === true
        && !snapshot.running
        && (snapshot.timedOut || snapshot.signal !== undefined || snapshot.exitCode !== 0);

      const response = processToolResponse(snapshot, { inCodeMode });

      return exitedWithFailure ? { ...response, isError: true } : response;
    },
  );
}

export function processLogFields(result: ProcessSnapshot): Partial<ToolLogFields> {
  const success = result.running || (!result.timedOut && !result.signal && result.exitCode === 0);

  const termination = result.timedOut
    ? `Command timed out after ${result.timeoutSeconds} seconds.`
    : result.signal
      ? `Process terminated by signal ${result.signal}.`
      : `Process exited with code ${result.exitCode ?? "unknown"}.`;

  return {
    sessionId: result.sessionId,
    running: result.running,
    exitCode: result.exitCode,
    success,
    ...optionalFields(success ? undefined : { error: termination }),
  };
}
