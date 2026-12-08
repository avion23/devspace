import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { open as openFile, stat } from "node:fs/promises";
import { basename, relative } from "node:path";
import { createContext, Script } from "node:vm";
import { errorCode } from "../core/error-code.js";
import { truncateChars } from "../core/output-budget.js";
import { isPathInsideRoot } from "../roots.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";
import {
  ALWAYS_SKIPPED_DIRS,
  isUnreadableEntryError,
  readContainedDir,
  resolveBoundedInt,
  resolveContainedPath,
  toPosixPath,
  type IntBounds,
} from "./shared.js";

/** Number of returned matching lines. */
export const SEARCH_MATCH_BOUNDS: IntBounds = { min: 1, max: 500, fallback: 100 };

/** Longest accepted search pattern, in UTF-16 code units. */
export const MAX_SEARCH_PATTERN_CHARS = 1000;

/** Longest accepted glob filter, in UTF-16 code units. */
export const MAX_SEARCH_GLOB_CHARS = 256;

/** Longest returned line text, in UTF-16 code units; longer lines are cut. */
export const MAX_SEARCH_LINE_CHARS = 300;

/** Wall-time budget for one search on either engine, measured on the monotonic clock. */
export const SEARCH_TIMEOUT_MS = 10_000;

/**
 * Longest the Node engine may hold the event loop matching one file. JavaScript regexes
 * backtrack, so a pathological pattern is interrupted here instead of stalling the server.
 */
const NODE_REGEX_FILE_BUDGET_MS = 250;
const MAX_NODE_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_CHECK_BYTES = 8192;
const MAX_RG_STDERR_CHARS = 4096;
const NOFOLLOW_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const RG_NO_MATCH_EXIT_CODE = 1;

/** Input options for searching file contents inside a workspace. */
export interface SearchFilesInput {
  pattern: string;
  path?: string;
  glob?: string;
  literal?: boolean;
  caseSensitive?: boolean;
  maxMatches?: number;
}

/** Single matching line from a workspace file search. */
export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

/** Root-contained file search result with engine provenance. */
export interface SearchFilesResult {
  matches: SearchMatch[];
  truncated: boolean;
  engine: "rg" | "node";
}

function validateSearchInput(input: SearchFilesInput): void {
  if (input.pattern.length === 0 || input.pattern.length > MAX_SEARCH_PATTERN_CHARS) {
    throw new Error(`pattern must be a non-empty string of at most ${MAX_SEARCH_PATTERN_CHARS} characters.`);
  }

  if (input.pattern.includes("\0")) {
    throw new Error("pattern cannot contain NUL bytes.");
  }

  if (input.glob === undefined) return;

  if (input.glob.length === 0 || input.glob.length > MAX_SEARCH_GLOB_CHARS) {
    throw new Error(`glob must be a non-empty string of at most ${MAX_SEARCH_GLOB_CHARS} characters.`);
  }

  if (input.glob.includes("\0")) {
    throw new Error("glob cannot contain NUL bytes.");
  }
}

function searchTimeoutError(): Error {
  return new Error(
    `Search timed out after ${SEARCH_TIMEOUT_MS}ms. Narrow path or glob, or simplify the pattern.`,
  );
}

function searchAbortedError(): Error {
  return new Error("Search aborted.");
}

// --- ripgrep engine -------------------------------------------------------------------------

/** One `rg --null` record: `<path>\0<line>:<text>`. The NUL keeps paths containing `:` unambiguous. */
function parseRgRecord(record: string, workspace: Workspace): SearchMatch | undefined {
  const pathEnd = record.indexOf("\0");

  if (pathEnd === -1) return undefined;

  const lineEnd = record.indexOf(":", pathEnd + 1);

  if (lineEnd === -1) return undefined;

  const lineNumber = Number(record.slice(pathEnd + 1, lineEnd));
  const matchedPath = record.slice(0, pathEnd);

  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return undefined;

  if (!isPathInsideRoot(matchedPath, workspace.canonicalRoot)) return undefined;

  const text = record.endsWith("\r") ? record.slice(lineEnd + 1, -1) : record.slice(lineEnd + 1);

  return {
    path: toPosixPath(relative(workspace.canonicalRoot, matchedPath)),
    line: lineNumber,
    text: truncateChars(text, MAX_SEARCH_LINE_CHARS),
  };
}

type RgOutcome =
  | { kind: "searched"; matches: SearchMatch[]; truncated: boolean }
  | { kind: "unavailable" };

/**
 * Streams `rg` output and stops the child as soon as `maxMatches` is exceeded, so cost is
 * proportional to the matches returned rather than to every match in the tree. The child is
 * owned by this call: it is killed on overflow, timeout, and abort, and its timer and abort
 * listener are released when it closes.
 */
function searchWithRg(
  workspace: Workspace,
  args: readonly string[],
  maxMatches: number,
  signal: AbortSignal | undefined,
): Promise<RgOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn("rg", args, { cwd: workspace.root, stdio: ["ignore", "pipe", "pipe"] });
    const matches: SearchMatch[] = [];
    let pending = "";
    let stderr = "";
    let truncated = false;
    let stopReason: Error | undefined;

    const stop = (reason?: Error) => {
      stopReason ??= reason;
      child.kill("SIGTERM");
    };

    const timer = setTimeout(() => stop(searchTimeoutError()), SEARCH_TIMEOUT_MS);
    const onAbort = () => stop(searchAbortedError());

    signal?.addEventListener("abort", onAbort, { once: true });

    const release = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (truncated) return;

      pending += chunk;
      let newline = pending.indexOf("\n");

      while (newline !== -1) {
        const match = parseRgRecord(pending.slice(0, newline), workspace);

        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");

        if (!match) continue;

        if (matches.length >= maxMatches) {
          truncated = true;
          pending = "";
          stop();

          return;
        }

        matches.push(match);
      }
    });

    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_RG_STDERR_CHARS) stderr += chunk.slice(0, MAX_RG_STDERR_CHARS - stderr.length);
    });

    child.once("error", (error) => {
      release();

      if (errorCode(error) === "ENOENT") resolve({ kind: "unavailable" });
      else reject(error);
    });

    child.once("close", (exitCode) => {
      release();

      if (stopReason) {
        reject(stopReason);

        return;
      }

      // rg exits 2 when some files were unreadable even though others matched; keep those matches.
      if (truncated || exitCode === 0 || exitCode === RG_NO_MATCH_EXIT_CODE || matches.length > 0) {
        resolve({ kind: "searched", matches, truncated });

        return;
      }

      reject(new Error(stderr.trim() || `rg search failed with exit code ${exitCode}.`));
    });

    // An abort that landed before the listener was attached would otherwise never be delivered.
    if (signal?.aborted) onAbort();
  });
}

function rgArgs(input: SearchFilesInput, canonicalTarget: string): string[] {
  const args = [
    "--no-config",
    "--color=never",
    "--line-number",
    "--no-heading",
    "--with-filename",
    "--null",
    "--no-messages",
    `--max-columns=${MAX_SEARCH_LINE_CHARS}`,
    "--max-columns-preview",
  ];

  if (input.literal) args.push("--fixed-strings");

  if (input.caseSensitive === false) args.push("--ignore-case");
  else args.push("--case-sensitive");

  if (input.glob !== undefined) args.push(`--glob=${input.glob}`);

  args.push("--", input.pattern, canonicalTarget);

  return args;
}

// --- Node fallback engine -------------------------------------------------------------------

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globFragmentToRegExpSource(pattern: string): string {
  let regexSource = "";
  let index = 0;

  while (index < pattern.length) {
    const ch = pattern[index]!;

    if (ch === "*" && pattern[index + 1] === "*") {
      // Collapse runs like `**/**/` into one wildcard so repeated globstars cannot stack backtracking.
      let end = index;

      while (pattern.startsWith("**/", end)) end += 3;

      if (end > index) {
        regexSource += "(?:.*/)?";
        index = end;
        continue;
      }

      while (pattern[index] === "*") index += 1;

      regexSource += ".*";
      continue;
    }

    if (ch === "*") {
      regexSource += "[^/]*";
      index += 1;
      continue;
    }

    if (ch === "?") {
      regexSource += "[^/]";
      index += 1;
      continue;
    }

    const closeIndex = ch === "{" ? pattern.indexOf("}", index + 1) : -1;

    if (closeIndex !== -1) {
      const alternatives = pattern
        .slice(index + 1, closeIndex)
        .split(",")
        .map((alternative) => globFragmentToRegExpSource(alternative));

      regexSource += `(?:${alternatives.join("|")})`;
      index = closeIndex + 1;
      continue;
    }

    regexSource += escapeRegexLiteral(ch);
    index += 1;
  }

  return regexSource;
}

/** Compiles the glob once per search; a pattern without `/` matches the file name at any depth, as in rg. */
function compileGlob(globPattern: string): (relPosixPath: string) => boolean {
  const negated = globPattern.startsWith("!");
  const rawPattern = negated ? globPattern.slice(1) : globPattern;
  const normalizedPattern = rawPattern.replace(/^\.?\//, "");

  if (!normalizedPattern) return () => true;

  const regex = new RegExp(`^${globFragmentToRegExpSource(normalizedPattern)}$`);
  const matchesFullPath = normalizedPattern.includes("/");

  return (relPosixPath) => regex.test(matchesFullPath ? relPosixPath : basename(relPosixPath)) !== negated;
}

/** Zero-based indexes of the lines that match, stopping once `limit` hits are collected. */
type LineScanner = (lines: readonly string[], limit: number, budgetMs: number) => number[];

interface RegexScanGlobals {
  regex: RegExp;
  lines: readonly string[];
  limit: number;
  hits: number[];
}

const REGEX_SCAN_SCRIPT = new Script(
  "for (let i = 0; i < lines.length && hits.length < limit; i++) { if (regex.test(lines[i])) hits.push(i); }",
);

/**
 * Regex scanning runs under `vm`'s interruptible timeout: V8 honours it inside regex
 * backtracking, which a plain `regex.test` on the main context never would.
 */
function createRegexScanner(regex: RegExp): LineScanner {
  const globals: RegexScanGlobals = { regex, lines: [], limit: 0, hits: [] };
  const context = createContext(globals);

  return (lines, limit, budgetMs) => {
    globals.lines = lines;
    globals.limit = limit;
    globals.hits = [];

    try {
      REGEX_SCAN_SCRIPT.runInContext(context, { timeout: Math.max(1, Math.floor(budgetMs)) });
    } catch (error) {
      if (errorCode(error) === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        throw new Error(
          `Search pattern exceeded its ${NODE_REGEX_FILE_BUDGET_MS}ms per-file matching budget (catastrophic backtracking). Simplify the pattern or set literal: true.`,
          { cause: error },
        );
      }

      throw error;
    } finally {
      globals.lines = [];
    }

    return globals.hits;
  };
}

function createLineScanner(input: SearchFilesInput): LineScanner {
  const caseSensitive = input.caseSensitive !== false;

  if (!input.literal) {
    try {
      return createRegexScanner(new RegExp(input.pattern, caseSensitive ? "" : "i"));
    } catch (error) {
      throw new Error(`Invalid search regular expression: ${input.pattern}`, { cause: error });
    }
  }

  const needle = caseSensitive ? input.pattern : input.pattern.toLowerCase();

  return (lines, limit) => {
    const hits: number[] = [];

    for (let index = 0; index < lines.length && hits.length < limit; index++) {
      const line = lines[index]!;

      if ((caseSensitive ? line : line.toLowerCase()).includes(needle)) hits.push(index);
    }

    return hits;
  };
}

function isBinaryBuffer(buffer: Buffer): boolean {
  return buffer.subarray(0, BINARY_CHECK_BYTES).includes(0);
}

/** Reads a regular file of at most `MAX_NODE_SEARCH_FILE_BYTES` without following a final symlink. */
async function readSearchableFile(canonicalFilePath: string): Promise<Buffer | undefined> {
  let fileHandle;

  try {
    fileHandle = await openFile(canonicalFilePath, NOFOLLOW_OPEN_FLAGS);
  } catch (error) {
    if (isUnreadableEntryError(error)) return undefined;

    throw error;
  }

  try {
    const fileStat = await fileHandle.stat();

    if (!fileStat.isFile() || fileStat.size > MAX_NODE_SEARCH_FILE_BYTES) return undefined;

    const buffer = Buffer.allocUnsafe(fileStat.size);
    let offset = 0;

    while (offset < fileStat.size) {
      const { bytesRead } = await fileHandle.read(buffer, offset, fileStat.size - offset, offset);

      if (bytesRead === 0) break;

      offset += bytesRead;
    }

    return buffer.subarray(0, offset);
  } finally {
    await fileHandle.close();
  }
}

/**
 * Pure-Node search used only when `rg` is not installed. Mirrors rg's defaults where it can
 * (skips dot-entries, binary files, and symlinks leaving the workspace) and is bounded by
 * `SEARCH_TIMEOUT_MS` overall plus `NODE_REGEX_FILE_BUDGET_MS` of regex time per file.
 */
async function searchWithNode(
  workspace: Workspace,
  canonicalTarget: string,
  input: SearchFilesInput,
  maxMatches: number,
  signal: AbortSignal | undefined,
): Promise<SearchFilesResult> {
  const scanLines = createLineScanner(input);
  const matchesGlob = input.glob === undefined ? undefined : compileGlob(input.glob);
  const deadline = performance.now() + SEARCH_TIMEOUT_MS;
  const matches: SearchMatch[] = [];
  let truncated = false;

  const remainingBudgetMs = (): number => {
    if (signal?.aborted) throw searchAbortedError();

    const remaining = deadline - performance.now();

    if (remaining <= 0) throw searchTimeoutError();

    return remaining;
  };

  const searchFile = async (canonicalFilePath: string): Promise<void> => {
    const relPath = toPosixPath(relative(workspace.canonicalRoot, canonicalFilePath));

    if (matchesGlob && !matchesGlob(relPath)) return;

    const content = await readSearchableFile(canonicalFilePath);

    if (!content || isBinaryBuffer(content)) return;

    const lines = content.toString("utf8").split(/\r?\n/);
    const budgetMs = Math.min(NODE_REGEX_FILE_BUDGET_MS, remainingBudgetMs());
    // One hit beyond the remaining room proves there was more to return.
    const hits = scanLines(lines, maxMatches - matches.length + 1, budgetMs);

    for (const lineIndex of hits) {
      if (matches.length >= maxMatches) {
        truncated = true;

        return;
      }

      matches.push({
        path: relPath,
        line: lineIndex + 1,
        text: truncateChars(lines[lineIndex]!, MAX_SEARCH_LINE_CHARS),
      });
    }
  };

  if ((await stat(canonicalTarget)).isFile()) {
    await searchFile(canonicalTarget);

    return { matches, truncated, engine: "node" };
  }

  const includeName = (name: string): boolean => !name.startsWith(".") && !ALWAYS_SKIPPED_DIRS.has(name);
  const visitedDirs = new Set<string>([canonicalTarget]);
  const pendingDirs: string[] = [canonicalTarget];

  while (pendingDirs.length > 0 && !truncated) {
    const currentDir = pendingDirs.pop()!;
    let children;

    remainingBudgetMs();

    try {
      children = await readContainedDir(currentDir, workspace.canonicalRoot, includeName);
    } catch (error) {
      if (currentDir !== canonicalTarget && isUnreadableEntryError(error)) continue;

      throw error;
    }

    const subdirs: string[] = [];

    for (const child of children) {
      if (truncated) break;

      if (child.kind === "file") {
        await searchFile(child.canonicalPath);
      } else if (!visitedDirs.has(child.canonicalPath)) {
        visitedDirs.add(child.canonicalPath);
        subdirs.push(child.canonicalPath);
      }
    }

    // Reverse so the stack pops subdirectories in name order: a deterministic depth-first walk.
    for (let index = subdirs.length - 1; index >= 0; index--) pendingDirs.push(subdirs[index]!);
  }

  return { matches, truncated, engine: "node" };
}

/**
 * Search workspace file contents using `rg` with strict argument separation and
 * canonical root containment, falling back to a pure-Node search only when `rg` is
 * not installed. Both engines stop at `maxMatches`, `SEARCH_TIMEOUT_MS`, or `signal`.
 */
export async function searchFilesTool(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  input: SearchFilesInput,
  signal?: AbortSignal,
): Promise<SearchFilesResult> {
  validateSearchInput(input);

  if (signal?.aborted) throw searchAbortedError();

  const maxMatches = resolveBoundedInt(input.maxMatches, "max_matches", SEARCH_MATCH_BOUNDS);
  const canonicalTarget = await resolveContainedPath(workspace, workspaces, input.path ?? ".");
  const outcome = await searchWithRg(workspace, rgArgs(input, canonicalTarget), maxMatches, signal);

  switch (outcome.kind) {
    case "searched":
      return { matches: outcome.matches, truncated: outcome.truncated, engine: "rg" };
    case "unavailable":
      return searchWithNode(workspace, canonicalTarget, input, maxMatches, signal);
  }
}
