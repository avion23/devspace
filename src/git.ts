import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isObjectValue, type WireInput } from "./json-value.js";

const execFileAsync = promisify(execFile);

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

const GIT_TIMEOUT_MS_BY_SUBCOMMAND: Record<string, number> = {
  diff: 20_000,
  add: 15_000,
};

export async function git(
  cwd: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; timeoutMs?: number } = {},
): Promise<GitCommandResult> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS_BY_SUBCOMMAND[args[0] ?? ""] ?? DEFAULT_GIT_TIMEOUT_MS;

  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env: {
        ...(options.env ? { ...process.env, ...options.env } : process.env),
        GIT_TERMINAL_PROMPT: "0",
        // git's stderr wording (matched by isNotAGitRepositoryError) must not
        // depend on the host locale.
        LC_ALL: "C",
      },
      maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
      timeout: timeoutMs,
      killSignal: "SIGTERM",
    });

    return { stdout, stderr };
  } catch (error) {
    // SAFETY: execFile rejects with an Error carrying `killed` when the timeout fired.
    if (isObjectValue(error) && (error as { killed?: unknown }).killed === true) {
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
  return isObjectValue(error)
    // SAFETY: execFile errors carry the child's stderr as a string.
    && typeof (error as { stderr?: unknown }).stderr === "string"
    && (error as { stderr: string }).stderr.includes(NOT_A_GIT_REPOSITORY_MESSAGE);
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
    await git(gitRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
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
