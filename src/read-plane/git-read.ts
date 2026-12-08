import { relative, sep } from "node:path";
import { budgetTextOutput } from "../core/output-budget.js";
import { git, gitCommandTimeoutMs, validateGitRefInput } from "../git.js";
import { AccessDeniedError, isPathInsideRoot } from "../roots.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";

const MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_LOG_LIMIT = 25;
const MIN_LOG_LIMIT = 1;
const MAX_LOG_LIMIT = 200;

const GIT_SAFETY_PREFIX_ARGS = [
  "--no-pager",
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

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;

  const truncated = Math.trunc(value);

  if (truncated < min) return min;

  if (truncated > max) return max;

  return truncated;
}

function toPosixPath(pathValue: string): string {
  return sep === "/" ? pathValue : pathValue.split(sep).join("/");
}

interface GitSubcommandArgs {
  subcommand: string;
  args: string[];
}

async function resolveRelativeGitPath(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  inputPath: string | undefined,
): Promise<string | undefined> {
  if (inputPath === undefined) return undefined;

  const resolvedPath = await workspaces.resolvePath(workspace, inputPath);

  if (!isPathInsideRoot(resolvedPath, workspace.canonicalRoot)) {
    throw new AccessDeniedError(`Path is outside workspace root: ${inputPath}`);
  }

  const relPath = relative(workspace.canonicalRoot, resolvedPath);

  return relPath ? toPosixPath(relPath) : ".";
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
      const limit = clampInt(input.limit, DEFAULT_LOG_LIMIT, MIN_LOG_LIMIT, MAX_LOG_LIMIT);
      const args = ["log", "--oneline", "--no-decorate", "-n", String(limit)];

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
 * safety flags, ref validation, root-contained pathspecs, and UTF-8 byte capping.
 */
export async function gitReadTool(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  input: GitReadInput,
): Promise<GitReadResult> {
  const relPath = await resolveRelativeGitPath(workspace, workspaces, input.path);
  const { subcommand, args } = buildGitSubcommandArgs(input, relPath);
  const fullArgs = [...GIT_SAFETY_PREFIX_ARGS, ...args];

  const { stdout } = await git(workspace.root, fullArgs, {
    timeoutMs: gitCommandTimeoutMs(subcommand),
  });

  const capped = budgetTextOutput(stdout, { maxBytes: MAX_OUTPUT_BYTES });

  return {
    op: input.op,
    output: capped.text,
    truncated: capped.truncated,
    totalBytes: capped.totalBytes,
  };
}
