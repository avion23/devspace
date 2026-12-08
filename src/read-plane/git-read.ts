import { budgetTextOutput } from "../core/output-budget.js";
import { git, gitCommandTimeoutMs, validateGitRefInput } from "../git.js";
import { optionalFields } from "../json-value.js";
import { AccessDeniedError, isPathInsideRoot } from "../roots.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";
import { resolveBoundedInt, workspaceRelativePath, type IntBounds } from "./shared.js";

/** Number of commits returned by `op: "log"`. */
export const GIT_LOG_LIMIT_BOUNDS: IntBounds = { min: 1, max: 200, fallback: 25 };

const GIT_SAFETY_PREFIX_ARGS = [
  "--no-pager",
  "--no-optional-locks",
  "-c",
  "diff.external=",
  "-c",
  "core.fsmonitor=false",
] as const;

/** Supported read-only git inspection operations. */
export const GIT_READ_OPERATIONS = [
  "status",
  "diff",
  "log",
  "branch",
  "show",
  "worktree_list",
] as const;

/** Union of supported read-only git inspection operations. */
export type GitReadOperation = (typeof GIT_READ_OPERATIONS)[number];

/** Input options for read-only git inspection inside a workspace. */
export interface GitReadInput {
  op: GitReadOperation;
  ref?: string;
  path?: string;
  staged?: boolean;
  limit?: number;
  statOnly?: boolean;
}

/** Bounded UTF-8 output from a read-only git operation. */
export interface GitReadResult {
  op: GitReadOperation;
  output: string;
  truncated: boolean;
  totalBytes: number;
}

interface GitSubcommandArgs {
  subcommand: string;
  args: string[];
}

/** Root-contained pathspec. Not canonicalized on disk: a pathspec may name a file deleted from the working tree. */
async function containedPathspec(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  inputPath: string,
): Promise<string> {
  const resolvedPath = await workspaces.resolvePath(workspace, inputPath);

  if (!isPathInsideRoot(resolvedPath, workspace.canonicalRoot)) {
    throw new AccessDeniedError(`Path is outside workspace root: ${inputPath}`);
  }

  return workspaceRelativePath(workspace, resolvedPath);
}

function buildGitSubcommandArgs(
  input: GitReadInput,
  relPath: string | undefined,
): GitSubcommandArgs {
  switch (input.op) {
    case "status": {
      const args = ["status", "--short", "--branch"];

      if (relPath !== undefined) {
        args.push("--", relPath);
      }

      return { subcommand: "status", args };
    }

    case "diff": {
      const args = ["diff", "--no-ext-diff", "--no-textconv"];

      if (input.staged) {
        args.push("--cached");
      }

      if (input.statOnly) {
        args.push("--stat");
      }

      if (input.ref !== undefined) {
        validateGitRefInput(input.ref, "ref");
        args.push(input.ref);
      }

      if (relPath !== undefined) {
        args.push("--", relPath);
      }

      return { subcommand: "diff", args };
    }

    case "log": {
      const limit = resolveBoundedInt(input.limit, "limit", GIT_LOG_LIMIT_BOUNDS);
      const args = ["log", "--no-ext-diff", "--no-textconv", "--oneline", "--no-decorate", "-n", String(limit)];

      if (input.statOnly) {
        args.push("--stat");
      }

      if (input.ref !== undefined) {
        validateGitRefInput(input.ref, "ref");
        args.push(input.ref);
      }

      if (relPath !== undefined) {
        args.push("--", relPath);
      }

      return { subcommand: "log", args };
    }

    case "branch": {
      return {
        subcommand: "branch",
        args: ["branch", "-a", "--no-color"],
      };
    }

    case "show": {
      if (input.ref === undefined) {
        throw new Error("ref is required for git show.");
      }

      validateGitRefInput(input.ref, "ref");

      const args = ["show", "--no-ext-diff", "--no-textconv"];

      if (input.statOnly) {
        args.push("--stat");
      }

      args.push(input.ref);

      if (relPath !== undefined) {
        args.push("--", relPath);
      }

      return { subcommand: "show", args };
    }

    case "worktree_list": {
      return {
        subcommand: "worktree",
        args: ["worktree", "list", "--porcelain"],
      };
    }

    default: {
      const exhaustive: never = input.op;

      throw new Error(`Unsupported git read operation: ${String(exhaustive)}`);
    }
  }
}

/**
 * Execute a read-only git inspection operation in a workspace with non-interactive
 * safety flags, ref validation, root-contained pathspecs, and output capped at
 * `DEFAULT_OUTPUT_MAX_BYTES` UTF-8 bytes (head and tail kept). Aborting `signal`
 * terminates the git process.
 */
export async function gitReadTool(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  input: GitReadInput,
  signal?: AbortSignal,
): Promise<GitReadResult> {
  const relPath = input.path === undefined
    ? undefined
    : await containedPathspec(workspace, workspaces, input.path);

  const { subcommand, args } = buildGitSubcommandArgs(input, relPath);
  const fullArgs = [...GIT_SAFETY_PREFIX_ARGS, ...args];

  const { stdout } = await git(workspace.root, fullArgs, {
    timeoutMs: gitCommandTimeoutMs(subcommand),
    ...optionalFields(signal ? { signal } : undefined),
  });

  const capped = budgetTextOutput(stdout);

  return {
    op: input.op,
    output: capped.text,
    truncated: capped.truncated,
    totalBytes: capped.totalBytes,
  };
}
