import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as z from "zod/v4";
import { childProcessEnvironment, GIT_AMBIENT_ENVIRONMENT_KEYS } from "./child-environment.js";
import { optionalFields, type WireInput } from "./json-value.js";

const execFileAsync = promisify(execFile);

const execErrorSchema = z.object({
  killed: z.boolean().nullish(),
  code: z.union([z.number(), z.string()]).nullish(),
  signal: z.string().nullish(),
  stderr: z.string().nullish(),
  stdout: z.string().nullish(),
}).passthrough();

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

export interface GitEligibility {
  ok: boolean;
  gitRoot?: string;
  hasHead?: boolean;
  reason?: "not_git";
  message?: string;
}

// Every git call is bounded so a hung git (lock contention, a slow
// filesystem, a credential prompt) cannot hold a tool call open. Subcommands
// that routinely do more work (staging or diffing a large tree) get a larger
// budget.
const DEFAULT_GIT_TIMEOUT_MS = 10_000;

const GIT_TIMEOUT_MS_BY_SUBCOMMAND = {
  diff: 20_000,
  add: 15_000,
  worktree: 15_000,
  stash: 15_000,
} satisfies Record<string, number>;

export function gitCommandTimeoutMs(subcommand: string | undefined): number {
  if (subcommand === "diff") return GIT_TIMEOUT_MS_BY_SUBCOMMAND.diff;

  if (subcommand === "add") return GIT_TIMEOUT_MS_BY_SUBCOMMAND.add;

  if (subcommand === "worktree") return GIT_TIMEOUT_MS_BY_SUBCOMMAND.worktree;

  if (subcommand === "stash") return GIT_TIMEOUT_MS_BY_SUBCOMMAND.stash;

  return DEFAULT_GIT_TIMEOUT_MS;
}

export function validateGitRefInput(value: string, label: string): void {
  if (!value || value.length > 256 || value.startsWith("-") || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} must be 1..256 characters, cannot start with '-', and cannot contain NUL or newline.`);
  }
}

/** Runs one bounded git command. Aborting `options.signal` terminates the git process at once. */
export async function git(
  cwd: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<GitCommandResult> {
  // Checked here so an already-abandoned call never spawns a process.
  if (options.signal?.aborted) throw new Error(`git ${args.join(" ")} aborted`);

  const timeoutMs = options.timeoutMs ?? gitCommandTimeoutMs(args[0]);
  const baseEnv = options.env ? { ...process.env, ...options.env } : process.env;

  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env: {
        ...childProcessEnvironment(baseEnv, GIT_AMBIENT_ENVIRONMENT_KEYS),
        GIT_TERMINAL_PROMPT: "0",
        // git's stderr wording (matched by isNotAGitRepositoryError) must not
        // depend on the host locale.
        LC_ALL: "C",
      },
      maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
      timeout: timeoutMs,
      killSignal: "SIGTERM",
      ...optionalFields(options.signal ? { signal: options.signal } : undefined),
    });

    return { stdout, stderr };
  } catch (error) {
    if (options.signal?.aborted) throw new Error(`git ${args.join(" ")} aborted`, { cause: error });

    const parsed = execErrorSchema.safeParse(error);

    if (parsed.success && parsed.data.killed === true) {
      throw new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`, { cause: error });
    }

    throw error;
  }
}

// git's own wording for "no repository here": the only failure of
// `rev-parse --is-inside-work-tree` that means "not git". Every other failure
// (git missing, a timeout, dubious ownership, a corrupt config) is a real error.
const NOT_A_GIT_REPOSITORY_MESSAGE = "fatal: not a git repository";

function isNotAGitRepositoryError(error: WireInput): boolean {
  const parsed = execErrorSchema.safeParse(error);

  return parsed.success && (parsed.data.stderr?.includes(NOT_A_GIT_REPOSITORY_MESSAGE) ?? false);
}

/**
 * One git spawn: is `cwd` inside a usable work tree? False when there is no
 * repository and when `cwd` is inside a `.git` directory (git answers
 * "false" there instead of failing). Any other git failure propagates.
 */
export async function isInsideGitWorkTree(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);

    return stdout.trim() === "true";
  } catch (error) {
    if (isNotAGitRepositoryError(error)) return false;

    throw error;
  }
}

export async function getGitEligibility(cwd: string): Promise<GitEligibility> {
  if (!await isInsideGitWorkTree(cwd)) {
    return {
      ok: false,
      reason: "not_git",
      message: "workspace is not inside a git repository",
    };
  }

  const gitRoot = (await git(cwd, ["rev-parse", "--show-toplevel"])).stdout.trim();

  try {
    await git(gitRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"]);
  } catch (error) {
    let headRef: string;

    try {
      headRef = (await git(gitRoot, ["symbolic-ref", "--quiet", "HEAD"])).stdout.trim();
    } catch {
      throw error;
    }

    const existingHeadRef = (await git(gitRoot, [
      "for-each-ref",
      "--format=%(refname)",
      "--count=1",
      "--",
      headRef,
    ])).stdout.trim();

    if (existingHeadRef) throw error;

    return {
      ok: true,
      gitRoot,
      hasHead: false,
    };
  }

  return { ok: true, gitRoot, hasHead: true };
}

export function safeWorkspaceRefSegment(workspaceId: string): string {
  const safe = workspaceId.replace(/[^A-Za-z0-9._-]/g, "-");

  return safe.length > 0 ? safe : createHash("sha256").update(workspaceId).digest("hex").slice(0, 16);
}
