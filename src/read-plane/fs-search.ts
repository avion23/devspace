import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, open as openFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import * as z from "zod/v4";
import { isJsonString } from "../json-value.js";
import { AccessDeniedError, isPathInsideRoot } from "../roots.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";
import { ALWAYS_SKIPPED_DIRS, clampInt, sortDirents, toPosixPath } from "./shared.js";

const execFileAsync = promisify(execFile);

const MAX_PATTERN_LENGTH = 1000;
const DEFAULT_MAX_MATCHES = 100;
const MIN_MAX_MATCHES = 1;
const MAX_MAX_MATCHES = 500;
const MAX_LINE_TEXT_CHARS = 300;
const RG_TIMEOUT_MS = 10_000;
const RG_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_NODE_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_CHECK_BYTES = 8192;
const NOFOLLOW_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

const execErrorSchema = z.object({
  killed: z.boolean().nullish(),
  code: z.union([z.number(), z.string()]).nullish(),
  stderr: z.string().nullish(),
  stdout: z.string().nullish(),
}).passthrough();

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
  if (!isJsonString(input.pattern) || input.pattern.length === 0 || input.pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`pattern must be a non-empty string of at most ${MAX_PATTERN_LENGTH} characters.`);
  }

  if (input.pattern.includes("\0")) {
    throw new Error("pattern cannot contain NUL bytes.");
  }

  if (input.glob !== undefined) {
    if (!isJsonString(input.glob)) {
      throw new Error("glob must be a string.");
    }

    if (input.glob.includes("\0")) {
      throw new Error("glob cannot contain NUL bytes.");
    }
  }
}

function toWorkspaceRelativePosixPath(
  matchedPath: string,
  workspace: Workspace,
): string | undefined {
  const absoluteMatch = isAbsolute(matchedPath)
    ? matchedPath
    : resolve(workspace.root, matchedPath);

  if (isPathInsideRoot(absoluteMatch, workspace.canonicalRoot)) {
    return toPosixPath(relative(workspace.canonicalRoot, absoluteMatch));
  }

  if (isPathInsideRoot(absoluteMatch, workspace.root)) {
    return toPosixPath(relative(workspace.root, absoluteMatch));
  }

  return undefined;
}

interface ParsedRgOutput {
  matches: SearchMatch[];
  truncated: boolean;
}

function parseRgStdout(
  stdout: string,
  workspace: Workspace,
  maxMatches: number,
): ParsedRgOutput {
  const matches: SearchMatch[] = [];
  let truncated = false;

  if (!stdout) {
    return { matches, truncated };
  }

  const lines = stdout.split(/\r?\n/);

  for (const rawLine of lines) {
    if (rawLine.length === 0) continue;

    const lineMatch = /^(.+?):(\d+):(.*)$/.exec(rawLine);

    if (!lineMatch) continue;

    const rawPath = lineMatch[1];
    const lineNumStr = lineMatch[2];
    const rawText = lineMatch[3];

    if (rawPath === undefined || lineNumStr === undefined || rawText === undefined) continue;

    const relPath = toWorkspaceRelativePosixPath(rawPath, workspace);

    if (relPath === undefined) continue;

    const lineNumber = Number.parseInt(lineNumStr, 10);

    if (!Number.isFinite(lineNumber) || lineNumber < 1) continue;

    if (matches.length >= maxMatches) {
      truncated = true;
      break;
    }

    matches.push({
      path: relPath,
      line: lineNumber,
      text: rawText.slice(0, MAX_LINE_TEXT_CHARS),
    });
  }

  return { matches, truncated };
}

function globFragmentToRegExpSource(pattern: string): string {
  let regexSource = "";
  let index = 0;

  while (index < pattern.length) {
    const ch = pattern[index];

    if (ch === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          regexSource += "(?:.*/)?";
          index += 3;
          continue;
        }

        regexSource += ".*";
        index += 2;
        continue;
      }

      regexSource += "[^/]*";
      index += 1;
      continue;
    }

    if (ch === "?") {
      regexSource += "[^/]";
      index += 1;
      continue;
    }

    if (ch === "{") {
      const closeIndex = pattern.indexOf("}", index + 1);

      if (closeIndex !== -1) {
        const alternatives = pattern
          .slice(index + 1, closeIndex)
          .split(",")
          .map((alt) => globFragmentToRegExpSource(alt));

        regexSource += `(?:${alternatives.join("|")})`;
        index = closeIndex + 1;
        continue;
      }
    }

    if (ch !== undefined) {
      regexSource += escapeRegexLiteral(ch);
    }

    index += 1;
  }

  return regexSource;
}

function globPatternToRegExp(pattern: string): RegExp {
  return new RegExp(`^${globFragmentToRegExpSource(pattern)}$`);
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesGlob(relPosixPath: string, globPattern: string): boolean {
  const negated = globPattern.startsWith("!");
  const rawPattern = negated ? globPattern.slice(1) : globPattern;

  const normalizedPattern = rawPattern.startsWith("./")
    ? rawPattern.slice(2)
    : rawPattern.startsWith("/")
      ? rawPattern.slice(1)
      : rawPattern;

  if (!normalizedPattern) return true;

  const regex = globPatternToRegExp(normalizedPattern);
  const target = normalizedPattern.includes("/") ? relPosixPath : basename(relPosixPath);
  const matched = regex.test(target);

  return negated ? !matched : matched;
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const checkLength = Math.min(buffer.length, BINARY_CHECK_BYTES);

  for (let i = 0; i < checkLength; i += 1) {
    if (buffer[i] === 0) return true;
  }

  return false;
}

interface LineMatcher {
  matchesLine: (line: string) => boolean;
}

function createLineMatcher(input: SearchFilesInput): LineMatcher {
  const caseSensitive = input.caseSensitive !== false;

  if (input.literal) {
    const needle = caseSensitive ? input.pattern : input.pattern.toLowerCase();

    return {
      matchesLine: (line: string): boolean => {
        const haystack = caseSensitive ? line : line.toLowerCase();

        return haystack.includes(needle);
      },
    };
  }

  let regex: RegExp;

  try {
    regex = new RegExp(input.pattern, caseSensitive ? "" : "i");
  } catch (error) {
    throw new Error(`Invalid search regular expression: ${input.pattern}`, { cause: error });
  }

  return {
    matchesLine: (line: string): boolean => regex.test(line),
  };
}

async function resolveSafeFileOrDir(
  entryPath: string,
  isSymlink: boolean,
  canonicalRoot: string,
): Promise<{ isDirectory: boolean; isFile: boolean; canonicalPath: string } | undefined> {
  if (isSymlink) {
    let targetCanonical: string;

    try {
      targetCanonical = await realpath(entryPath);
    } catch {
      return undefined;
    }

    if (!isPathInsideRoot(targetCanonical, canonicalRoot)) {
      return undefined;
    }

    try {
      const targetStat = await stat(targetCanonical);

      return {
        isDirectory: targetStat.isDirectory(),
        isFile: targetStat.isFile(),
        canonicalPath: targetCanonical,
      };
    } catch {
      return undefined;
    }
  }

  let entryStat;

  try {
    entryStat = await lstat(entryPath);
  } catch {
    return undefined;
  }

  if (entryStat.isSymbolicLink()) {
    return resolveSafeFileOrDir(entryPath, true, canonicalRoot);
  }

  let canonicalPath: string;

  try {
    canonicalPath = await realpath(entryPath);
  } catch {
    return undefined;
  }

  if (!isPathInsideRoot(canonicalPath, canonicalRoot)) {
    return undefined;
  }

  return {
    isDirectory: entryStat.isDirectory(),
    isFile: entryStat.isFile(),
    canonicalPath,
  };
}

async function searchFilesWithNode(
  workspace: Workspace,
  targetPath: string,
  input: SearchFilesInput,
  maxMatches: number,
): Promise<SearchFilesResult> {
  const matcher = createLineMatcher(input);
  const globFilter = input.glob && input.glob.length > 0 ? input.glob : undefined;
  const matches: SearchMatch[] = [];
  let truncated = false;

  async function searchSingleFile(canonicalFilePath: string): Promise<void> {
    if (truncated) return;

    if (!isPathInsideRoot(canonicalFilePath, workspace.canonicalRoot)) return;

    const relPath = toPosixPath(relative(workspace.canonicalRoot, canonicalFilePath));

    if (globFilter !== undefined && !matchesGlob(relPath, globFilter)) {
      return;
    }

    let content: Buffer;

    try {
      const fileHandle = await openFile(canonicalFilePath, NOFOLLOW_OPEN_FLAGS);

      try {
        const fileStat = await fileHandle.stat();

        if (!fileStat.isFile() || fileStat.size > MAX_NODE_SEARCH_FILE_BYTES) {
          return;
        }

        const buffer = Buffer.allocUnsafe(fileStat.size);
        let offset = 0;

        while (offset < fileStat.size) {
          const { bytesRead } = await fileHandle.read(buffer, offset, fileStat.size - offset, offset);

          if (bytesRead === 0) break;

          offset += bytesRead;
        }

        content = buffer.subarray(0, offset);
      } finally {
        await fileHandle.close();
      }
    } catch {
      return;
    }

    if (isBinaryBuffer(content)) return;

    const lines = content.toString("utf8").split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];

      if (lineText === undefined) continue;

      if (!matcher.matchesLine(lineText)) continue;

      if (matches.length >= maxMatches) {
        truncated = true;

        return;
      }

      matches.push({
        path: relPath,
        line: i + 1,
        text: lineText.slice(0, MAX_LINE_TEXT_CHARS),
      });
    }
  }

  const targetStat = await stat(targetPath);

  if (targetStat.isFile()) {
    await searchSingleFile(targetPath);

    return {
      matches,
      truncated,
      engine: "node",
    };
  }

  if (!targetStat.isDirectory()) {
    return {
      matches,
      truncated,
      engine: "node",
    };
  }

  const visitedDirs = new Set<string>([targetPath]);

  async function walk(currentDir: string): Promise<void> {
    if (truncated) return;

    const dirents = sortDirents(await readdir(currentDir, { withFileTypes: true }));

    for (const entry of dirents) {
      if (truncated) return;

      const entryPath = join(currentDir, entry.name);

      const resolved = await resolveSafeFileOrDir(
        entryPath,
        entry.isSymbolicLink(),
        workspace.canonicalRoot,
      );

      if (!resolved) continue;

      if (resolved.isDirectory) {
        if (ALWAYS_SKIPPED_DIRS.has(entry.name)) continue;

        if (!visitedDirs.has(resolved.canonicalPath)) {
          visitedDirs.add(resolved.canonicalPath);
          await walk(resolved.canonicalPath);
        }

        continue;
      }

      if (resolved.isFile) {
        await searchSingleFile(resolved.canonicalPath);
      }
    }
  }

  await walk(targetPath);

  return {
    matches,
    truncated,
    engine: "node",
  };
}

/**
 * Search workspace file contents using `rg` with strict argument separation and
 * canonical root containment, falling back to a pure-Node search when `rg` is
 * unavailable (`ENOENT`).
 */
export async function searchFilesTool(
  workspace: Workspace,
  workspaces: WorkspaceRegistry,
  input: SearchFilesInput,
): Promise<SearchFilesResult> {
  validateSearchInput(input);

  const requestedPath = input.path ?? ".";
  const targetPath = await workspaces.resolvePath(workspace, requestedPath);

  if (!isPathInsideRoot(targetPath, workspace.canonicalRoot)) {
    throw new AccessDeniedError(`Path is outside workspace root: ${requestedPath}`);
  }

  await stat(targetPath);

  const maxMatches = clampInt(input.maxMatches, DEFAULT_MAX_MATCHES, MIN_MAX_MATCHES, MAX_MAX_MATCHES);

  const args = [
    "--no-config",
    "--color=never",
    "--line-number",
    "--no-heading",
    "--with-filename",
    "--max-columns=300",
    "--max-columns-preview",
  ];

  if (input.literal) {
    args.push("--fixed-strings");
  }

  if (input.caseSensitive === true) {
    args.push("--case-sensitive");
  } else if (input.caseSensitive === false) {
    args.push("--ignore-case");
  }

  if (input.glob !== undefined && input.glob.length > 0) {
    args.push(`--glob=${input.glob}`);
  }

  args.push("--", input.pattern, targetPath);

  try {
    const { stdout } = await execFileAsync("rg", args, {
      cwd: workspace.root,
      timeout: RG_TIMEOUT_MS,
      maxBuffer: RG_MAX_BUFFER_BYTES,
      killSignal: "SIGTERM",
    });

    const parsed = parseRgStdout(stdout, workspace, maxMatches);

    return {
      matches: parsed.matches,
      truncated: parsed.truncated,
      engine: "rg",
    };
  } catch (error) {
    const parsedError = execErrorSchema.safeParse(error);

    if (parsedError.success && parsedError.data.code === "ENOENT") {
      return searchFilesWithNode(workspace, targetPath, input, maxMatches);
    }

    if (parsedError.success && parsedError.data.code === 1) {
      return {
        matches: [],
        truncated: false,
        engine: "rg",
      };
    }

    if (parsedError.success && parsedError.data.killed === true) {
      throw new Error(`rg search timed out after ${RG_TIMEOUT_MS}ms`, { cause: error });
    }

    const stderrText = parsedError.success && parsedError.data.stderr
      ? parsedError.data.stderr.trim()
      : "rg search failed";

    throw new Error(stderrText, { cause: error });
  }
}
