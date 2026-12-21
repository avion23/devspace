import { optionalFields, type WireInput } from "./json-value.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, type WriteStream } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveShellCommand, terminateProcessTree, type KillableProcess } from "./process-platform.js";
import { errorCode } from "./core/error-code.js";
import type { JobStatus } from "./core/job-types.js";
import { decodeUtf8FromOffset } from "./core/output-budget.js";
import { settleWithin } from "./core/wait-window.js";
import { canTransition, fsmStart, fsmStep, fsmStepOrStay, type FsmSnapshot, type TransitionTable } from "./fsm.js";
import { childProcessEnvironment } from "./child-environment.js";

export type ProcessSessionState =
  | "spawning"
  | "running"
  | "stopping"
  | "flushing_log"
  | "completed"
  | "failed";

export type ProcessSessionEvent =
  | "spawned"
  | "stop"
  | "exited"
  | "fail"
  | "log_flushed"
  | "spawn_failed";

export const PROCESS_SESSION_TRANSITIONS: TransitionTable<ProcessSessionState, ProcessSessionEvent> = {
  spawning: { spawned: "running", spawn_failed: "failed", exited: "flushing_log", fail: "flushing_log" },
  running: { stop: "stopping", exited: "flushing_log", fail: "flushing_log" },
  stopping: { exited: "flushing_log", fail: "flushing_log" },
  flushing_log: { log_flushed: "completed", fail: "failed" },
  completed: {},
  failed: {},
};

function isSessionActive(state: ProcessSessionState): boolean {
  return state !== "completed" && state !== "failed";
}

export const DEFAULT_EXEC_YIELD_MS = 50_000;
const DEFAULT_INTERACTIVE_YIELD_MS = 250;
export const DEFAULT_POLL_YIELD_MS = 50_000;
export const MAX_PROCESS_YIELD_MS = 55_000;
export const CODE_MODE_MAX_PROCESS_YIELD_MS = 60 * 60_000;

export const DEFAULT_MAX_OUTPUT_TOKENS = 3_000;
const DEFAULT_BUFFER_CHARACTERS = 1_000_000;
const DEFAULT_MAX_CONCURRENT_SESSIONS = 32;
const DEFAULT_MAX_LOG_BYTES = 16 * 1024 * 1024;
export const DEFAULT_COMPLETED_SESSION_TTL_MS = 60 * 60_000;
export const DEFAULT_MAX_COMPLETED_SESSIONS = 128;
const DEFAULT_LOG_RETENTION_MS = 15 * 60_000;

/** Grace between the signal that stops a session and the SIGKILL sent if its process group is still alive. */
export const STOP_ESCALATION_MS = 1_000;
const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const OWNER_TERMINATE_GRACE_MS = 2_000;
const OWNER_KILL_WAIT_MS = 2_000;
export const LOCAL_CALLER_ID = "devspace:local";

/** Owner identity for jobs and process sessions: the OAuth client, or the local caller when unauthenticated. */
export function resolveCallerId(authInfo: { clientId?: string } | undefined): string {
  return authInfo?.clientId ?? LOCAL_CALLER_ID;
}

async function allExitWithin(sessions: ProcessSession[], ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      Promise.all(sessions.map((session) => session.exitPromise)).then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface StartCommandInput {
  workspaceId: string;
  callerId?: string;
  command: string;
  cwd: string;
  workspaceRoot?: string;
  tty?: boolean;
  columns?: number;
  rows?: number;
  yieldTimeMs?: number;
  maxOutputTokens?: number;
  /** Execution deadline across all polls; the process group is stopped when it passes. */
  timeoutSeconds?: number;
  /** When true, callers (such as bash / write_stdin) treat non-zero exit as an MCP tool error. */
  errorOnFailure?: boolean;
  /** Run `shell ...args command` (or the command on stdin) instead of the user's $SHELL. */
  shellConfig?: {
    shell: string;
    args: string[];
    commandTransport?: "argv" | "stdin";
  };
}

export interface WriteStdinInput {
  workspaceId: string;
  callerId?: string;
  sessionId: number;
  chars?: string;
  columns?: number;
  rows?: number;
  yieldTimeMs?: number;
  maxOutputTokens?: number;
}

export interface ProcessSnapshot {
  sessionId?: number;
  output: string;
  outputTruncated: boolean;
  running: boolean;
  exitCode?: number;
  signal?: string;
  timedOut: boolean;
  timeoutSeconds?: number;
  errorOnFailure?: boolean;
  wallTimeMs: number;
}

export interface ProcessSessionSummary {
  sessionId: number;
  workspaceId: string;
  status: JobStatus;
  running: boolean;
  exitCode?: number;
  signal?: string;
  timedOut: boolean;
  timeoutSeconds?: number;
  wallTimeMs: number;
  logAvailable: boolean;
}

/** Tail of a process session's output as read by `readOwnedLog`. */
export interface ProcessLogTail {
  text: string;
  /** UTF-8 size of the whole log, of which `text` is the end. */
  totalBytes: number;
  /** Whether output older than `text` exists but was not returned. */
  truncated: boolean;
}

/** Default and largest tail window `readOwnedLog` reads, in bytes. */
const DEFAULT_LOG_TAIL_BYTES = 64 * 1024;
const MAX_LOG_TAIL_BYTES = 1024 * 1024;

/** In-memory output kept per session after it has been drained to the caller, in UTF-16 code units. */
const RETAINED_OUTPUT_CHARACTERS = 65_536;

/** Keeps the last `maxCharacters` UTF-16 code units without leaving half of a surrogate pair at the cut. */
function tailCharacters(text: string, maxCharacters: number): string {
  if (text.length <= maxCharacters) return text;

  const tail = text.slice(-maxCharacters);
  const first = tail.charCodeAt(0);

  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail;
}

interface ManagedProcess {
  /** Absent when the process cannot take input: its stdin was closed after delivering the command. */
  write?(data: string): void;
  kill(signal?: NodeJS.Signals): void;
  resize?(columns: number, rows: number): void;
  /** Destroys our pipe ends; descendants that escaped the group may still hold them. */
  closeStdio?(): void;
}

interface ProcessSession {
  id: number;
  workspaceId: string;
  callerId: string;
  process?: ManagedProcess;
  startedAt: number;
  startedAtMonotonic: number;
  columns: number;
  rows: number;
  buffer: HeadTailBuffer;
  loggedBytes: number;
  logTruncated: boolean;
  logStream?: WriteStream;
  logPath?: string;
  fsm: FsmSnapshot<ProcessSessionState, ProcessSessionEvent>;
  exitCode?: number;
  signal?: string;
  failure?: Error;
  timeoutSeconds?: number;
  errorOnFailure?: boolean;
  /** Why a stop was requested, when the reason changes the reported outcome; a plain stop records none. */
  stopCause?: "cancelled" | "timed_out";
  retainedOutput?: string;
  deadlineTimer?: NodeJS.Timeout;
  escalationTimer?: NodeJS.Timeout;
  terminationPromise?: Promise<void>;
  resolveTermination?: () => void;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  cleanupTimer?: NodeJS.Timeout;
}

interface ProcessSessionManagerOptions {
  maxBufferCharacters?: number;
  maxConcurrentSessions?: number;
  maxLogBytes?: number;
  defaultExecYieldMs?: number;
  defaultPollYieldMs?: number;
  maxYieldMs?: number;
  codeModeMaxYieldMs?: number;
  completedSessionTtlMs?: number;
  maxCompletedSessions?: number;
  /** Directory for each session's complete output. Without it, output is only kept in memory. */
  logDir?: string;
  logRetentionMs?: number;
}

function boundedInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;

  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Duration and output limits must be non-negative.");
  }

  return Math.min(Math.floor(value), maximum);
}

/** Reads the last `windowBytes` of a session log; `undefined` when the file has already been reaped. */
async function readLogFileTail(logPath: string, windowBytes: number): Promise<ProcessLogTail | undefined> {
  let handle;

  try {
    handle = await openFile(logPath, "r");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;

    throw error;
  }

  try {
    // fstat on the open descriptor: size and bytes come from the same file even if the path is replaced.
    const { size } = await handle.stat();
    const readLength = Math.min(size, windowBytes);
    const offset = size - readLength;
    const buffer = Buffer.allocUnsafe(readLength);
    let filled = 0;

    while (filled < readLength) {
      const { bytesRead } = await handle.read(buffer, filled, readLength - filled, offset + filled);

      if (bytesRead === 0) break;

      filled += bytesRead;
    }

    return {
      text: decodeUtf8FromOffset(buffer.subarray(0, filled), offset),
      totalBytes: size,
      truncated: offset > 0,
    };
  } finally {
    await handle.close();
  }
}

function terminalSize(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;

  if (!Number.isInteger(value) || value < 1 || value > 1_000) {
    throw new Error("Terminal dimensions must be integers between 1 and 1000.");
  }

  return value;
}

function processEnvironment(input?: {
  workspaceId?: string;
  workspaceRoot?: string;
}) {
  return {
    ...Object.fromEntries(
      Object.entries(childProcessEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    NO_COLOR: "1",
    TERM: "dumb",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GH_PAGER: "cat",
    CODEX_CI: "1",
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    ...optionalFields(input?.workspaceId ? { DEVSPACE_WORKSPACE_ID: input.workspaceId } : undefined),
    ...optionalFields(input?.workspaceRoot ? { DEVSPACE_WORKSPACE_ROOT: input.workspaceRoot } : undefined),
  };
}

function codePointLength(value: string): number {
  let count = 0;

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);

      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }

    count += 1;
  }

  return count;
}

function takeHead(value: string, count: number): string {
  if (count <= 0) return "";

  let seen = 0;
  let index = 0;

  while (index < value.length && seen < count) {
    const code = value.charCodeAt(index);

    if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);

      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }

    index += 1;
    seen += 1;
  }

  return value.slice(0, index);
}

function takeTail(value: string, count: number): string {
  if (count <= 0) return "";

  let seen = 0;
  let index = value.length;

  while (index > 0 && seen < count) {
    index -= 1;
    const code = value.charCodeAt(index);

    if (code >= 0xdc00 && code <= 0xdfff && index > 0) {
      const prev = value.charCodeAt(index - 1);

      if (prev >= 0xd800 && prev <= 0xdbff) index -= 1;
    }

    seen += 1;
  }

  return value.slice(index);
}

interface CharacterBudget {
  head: number;
  tail: number;
}

function splitBudget(maxCharacters: number): CharacterBudget {
  return {
    head: Math.ceil(maxCharacters / 2),
    tail: Math.floor(maxCharacters / 2),
  };
}

function formatHeadTail(head: string, tail: string, omittedCharacters: number): string {
  if (omittedCharacters <= 0) return head + tail;

  return `${head}\n... output truncated (${omittedCharacters} characters omitted) ...\n${tail}`;
}

export class HeadTailBuffer {
  private readonly headBudget: number;
  private readonly tailBudget: number;
  private headChunks: string[] = [];
  private headCharacters = 0;
  private headFinalized = false;
  private tailChunks: Array<{ text: string; count: number }> = [];
  private tailCharacters = 0;
  private totalCharacters = 0;

  constructor(private readonly maxCharacters: number) {
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
      throw new Error("Head/tail buffer limit must be a positive integer.");
    }

    const budget = splitBudget(maxCharacters);
    this.headBudget = budget.head;
    this.tailBudget = budget.tail;
  }

  append(output: string): void {
    if (!output) return;

    const chunkCharacters = codePointLength(output);
    const previousTotal = this.totalCharacters;
    this.totalCharacters += chunkCharacters;

    if (!this.headFinalized && this.totalCharacters <= this.maxCharacters) {
      this.headChunks.push(output);
      this.headCharacters += chunkCharacters;

      return;
    }

    if (!this.headFinalized && previousTotal <= this.maxCharacters) {
      const combined = `${this.headChunks.join("")}${output}`;
      const keptHead = takeHead(combined, this.headBudget);
      const keptTail = takeTail(combined, this.tailBudget);
      this.headChunks = keptHead ? [keptHead] : [];
      this.headCharacters = codePointLength(keptHead);
      this.headFinalized = true;
      this.tailChunks = keptTail ? [{ text: keptTail, count: codePointLength(keptTail) }] : [];
      this.tailCharacters = this.tailChunks.reduce((sum, entry) => sum + entry.count, 0);

      return;
    }

    this.headFinalized = true;
    this.pushTailChunk(output, chunkCharacters);
  }

  hasOutput(): boolean {
    return this.totalCharacters > 0;
  }

  peek(maxCharacters: number): TruncatedOutput {
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
      throw new Error("Output limit must be a positive integer.");
    }

    const head = this.headChunks.join("");
    const tail = this.tailChunks.map((entry) => entry.text).join("");

    const omittedByBuffer = Math.max(
      0,
      this.totalCharacters - this.headCharacters - this.tailCharacters,
    );

    const retained = formatHeadTail(head, tail, omittedByBuffer);
    const output = truncateOutput(retained, maxCharacters);

    return { output: output.output, truncated: omittedByBuffer > 0 || output.truncated };
  }

  drain(maxCharacters: number): TruncatedOutput {
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
      throw new Error("Output limit must be a positive integer.");
    }

    const head = this.headChunks.join("");
    const tail = this.tailChunks.map((entry) => entry.text).join("");

    const omittedByBuffer = Math.max(
      0,
      this.totalCharacters - this.headCharacters - this.tailCharacters,
    );

    const retained = formatHeadTail(head, tail, omittedByBuffer);
    const output = truncateOutput(retained, maxCharacters);
    const truncated = omittedByBuffer > 0 || output.truncated;

    this.headChunks = [];
    this.headCharacters = 0;
    this.headFinalized = false;
    this.tailChunks = [];
    this.tailCharacters = 0;
    this.totalCharacters = 0;

    return { output: output.output, truncated };
  }

  private pushTailChunk(text: string, count: number): void {
    if (this.tailBudget <= 0) return;

    if (count >= this.tailBudget) {
      const trimmed = takeTail(text, this.tailBudget);
      this.tailChunks = trimmed ? [{ text: trimmed, count: this.tailBudget }] : [];
      this.tailCharacters = trimmed ? this.tailBudget : 0;

      return;
    }

    this.tailChunks.push({ text, count });
    this.tailCharacters += count;

    while (this.tailChunks.length > 0 && this.tailCharacters > this.tailBudget) {
      const oldest = this.tailChunks[0]!;
      const excess = this.tailCharacters - this.tailBudget;

      if (oldest.count <= excess) {
        this.tailChunks.shift();
        this.tailCharacters -= oldest.count;
      } else {
        const keep = oldest.count - excess;
        const trimmed = takeTail(oldest.text, keep);
        this.tailChunks[0] = { text: trimmed, count: keep };
        this.tailCharacters = this.tailBudget;
      }
    }
  }
}

interface TruncatedOutput {
  output: string;
  truncated: boolean;
}

function truncateOutput(output: string, maxCharacters: number): TruncatedOutput {
  const outputCharacters = codePointLength(output);

  if (outputCharacters <= maxCharacters) return { output, truncated: false };

  const marker = "\n... output truncated ...\n";
  const markerCharacters = codePointLength(marker);
  const available = Math.max(0, maxCharacters - markerCharacters);
  const budget = splitBudget(available);

  return {
    output: takeHead(output, budget.head) + marker + takeTail(output, budget.tail),
    truncated: true,
  };
}

const MAX_RECENT_PROCESS_IDS = 16;

/**
 * Groups the commands started on behalf of one caller, such as a Code Mode script.
 * Commands are adopted as soon as they spawn, so terminate() also covers a command
 * whose exec_command call has not returned its session ID yet.
 */
export class ProcessOwner {
  private readonly sessions = new Map<ProcessSession, (signal: NodeJS.Signals) => void>();
  private readonly recentIds: number[] = [];
  private terminated = false;

  constructor(readonly callerId = LOCAL_CALLER_ID) {}

  get isTerminated(): boolean {
    return this.terminated;
  }

  activeSessionIds(): number[] {
    const active: number[] = [];

    for (const session of this.sessions.keys()) {
      if (isSessionActive(session.fsm.state)) active.push(session.id);
    }

    return active;
  }

  recentSessionIds(): number[] {
    return [...this.recentIds];
  }

  adopt(session: ProcessSession, stopSession?: (signal: NodeJS.Signals) => void): void {
    const stopper = stopSession ?? ((signal: NodeJS.Signals) => {
      session.process?.kill(signal);

      if (signal === "SIGKILL") session.process?.closeStdio?.();
    });

    this.sessions.set(session, stopper);

    if (!this.recentIds.includes(session.id)) {
      this.recentIds.push(session.id);

      if (this.recentIds.length > MAX_RECENT_PROCESS_IDS) this.recentIds.shift();
    }

    void session.exitPromise.then(() => this.sessions.delete(session));

    if (this.terminated && isSessionActive(session.fsm.state)) stopper("SIGTERM");
  }

  /**
   * Stops every adopted command. Resolves with how many commands were killed
   * but never confirmed their exit: a descendant that left the process group
   * (e.g. via setsid) can keep inherited output open indefinitely, so the
   * final wait is bounded and reported instead of treated as success.
   */
  async terminate(): Promise<number> {
    this.terminated = true;
    const running = [...this.sessions.entries()].filter(([session]) => isSessionActive(session.fsm.state));

    for (const [, stopSession] of running) stopSession("SIGTERM");

    const sessions = running.map(([session]) => session);

    if (await allExitWithin(sessions, OWNER_TERMINATE_GRACE_MS)) return 0;

    for (const [session] of running) {
      if (isSessionActive(session.fsm.state)) {
        session.process?.kill("SIGKILL");
        session.process?.closeStdio?.();
      }
    }

    await allExitWithin(sessions, OWNER_KILL_WAIT_MS);

    return sessions.filter((session) => isSessionActive(session.fsm.state)).length;
  }
}

function assertNoNulBytes(input: StartCommandInput): void {
  if (input.command.includes("\0")) {
    throw new Error("Command must not contain NUL bytes.");
  }

  if (input.cwd.includes("\0")) {
    throw new Error("Working directory must not contain NUL bytes.");
  }

  if (
    input.shellConfig
    && (input.shellConfig.shell.includes("\0") || input.shellConfig.args.some((arg) => arg.includes("\0")))
  ) {
    throw new Error("Shell configuration must not contain NUL bytes.");
  }
}

export class ProcessSessionManager {
  private readonly sessions = new Map<number, ProcessSession>();
  private readonly completedSessionIds = new Set<number>();
  private readonly owners = new AsyncLocalStorage<ProcessOwner>();
  private readonly maxBufferCharacters: number;
  private readonly maxConcurrentSessions: number;
  private readonly maxLogBytes: number;
  private readonly defaultExecYieldMs: number;
  private readonly defaultPollYieldMs: number;
  private readonly maxYieldMs: number;
  private readonly codeModeMaxYieldMs: number;
  private readonly completedSessionTtlMs: number;
  private readonly maxCompletedSessions: number;
  private readonly logDir?: string;
  private readonly logRetentionMs: number;
  private logDirReady = false;
  private nextSessionId = 1;

  constructor(options: ProcessSessionManagerOptions = {}) {
    this.maxBufferCharacters = options.maxBufferCharacters ?? DEFAULT_BUFFER_CHARACTERS;
    this.maxConcurrentSessions = options.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS;
    this.maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.maxYieldMs = options.maxYieldMs ?? MAX_PROCESS_YIELD_MS;
    this.codeModeMaxYieldMs = options.codeModeMaxYieldMs ?? CODE_MODE_MAX_PROCESS_YIELD_MS;
    this.defaultExecYieldMs = options.defaultExecYieldMs ?? Math.min(DEFAULT_EXEC_YIELD_MS, this.maxYieldMs);
    this.defaultPollYieldMs = options.defaultPollYieldMs ?? Math.min(DEFAULT_POLL_YIELD_MS, this.maxYieldMs);

    if (
      !Number.isFinite(this.maxYieldMs) || this.maxYieldMs < 1
      || !Number.isFinite(this.codeModeMaxYieldMs) || this.codeModeMaxYieldMs < 1
      || !Number.isFinite(this.defaultExecYieldMs) || this.defaultExecYieldMs < 0 || this.defaultExecYieldMs > this.maxYieldMs
      || !Number.isFinite(this.defaultPollYieldMs) || this.defaultPollYieldMs < 0 || this.defaultPollYieldMs > this.maxYieldMs
    ) {
      throw new Error("Process yield bounds must satisfy 0 <= defaultExecYieldMs, defaultPollYieldMs <= maxYieldMs and codeModeMaxYieldMs >= 1.");
    }

    this.completedSessionTtlMs = options.completedSessionTtlMs ?? DEFAULT_COMPLETED_SESSION_TTL_MS;
    this.maxCompletedSessions = options.maxCompletedSessions ?? DEFAULT_MAX_COMPLETED_SESSIONS;
    this.logDir = options.logDir;
    this.logRetentionMs = options.logRetentionMs ?? DEFAULT_LOG_RETENTION_MS;
    // Timers that delete a finished session's log do not survive a restart.
    this.reapStaleLogs();
  }

  /** Runs fn so that every command it starts is adopted by owner. */
  runOwned<T>(owner: ProcessOwner, fn: () => T): T {
    return this.owners.run(owner, fn);
  }

  async start(input: StartCommandInput): Promise<ProcessSnapshot> {
    assertNoNulBytes(input);

    const owner = this.owners.getStore();

    if (owner?.isTerminated) throw new Error("The caller that owns this command was stopped.");
    // Validate before spawning: rejected limits must not leave a child behind.
    // Inside Code Mode (owner !== undefined), omitted yieldTimeMs waits synchronously for completion.

    const yieldTimeMs = owner !== undefined
      ? (input.yieldTimeMs === undefined
        ? undefined
        : boundedInteger(input.yieldTimeMs, 0, this.codeModeMaxYieldMs))
      : boundedInteger(input.yieldTimeMs, this.defaultExecYieldMs, this.maxYieldMs);

    boundedInteger(input.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 100_000);

    if (input.timeoutSeconds !== undefined && (!Number.isFinite(input.timeoutSeconds) || input.timeoutSeconds <= 0)) {
      throw new Error("Execution timeout must be positive and finite.");
    }

    const activeCount = [...this.sessions.values()].filter((entry) => isSessionActive(entry.fsm.state)).length;

    if (activeCount >= this.maxConcurrentSessions) {
      throw new Error(`Maximum concurrent process sessions reached (${this.maxConcurrentSessions}).`);
    }

    const session = this.createSession(input, owner?.callerId);
    this.sessions.set(session.id, session);

    try {
      if (input.tty && process.platform !== "win32") await this.startPty(session, input);
      else this.startPipe(session, input);
    } catch (error) {
      // A child that failed asynchronously has already left `spawning`; the event is then ignored.
      session.fsm = fsmStepOrStay(PROCESS_SESSION_TRANSITIONS, session.fsm, "spawn_failed");

      this.discardLog(session);
      this.sessions.delete(session.id);
      throw error;
    }

    // A command that exited before spawn returned is already flushing or done; the event is then ignored.
    session.fsm = fsmStepOrStay(PROCESS_SESSION_TRANSITIONS, session.fsm, "spawned");

    owner?.adopt(session, (signal) => this.stop(session, signal));

    if (input.timeoutSeconds !== undefined) {
      session.timeoutSeconds = input.timeoutSeconds;

      if (session.fsm.state === "running") {
        session.deadlineTimer = setTimeout(() => {
          if (session.fsm.state !== "running") return;
          session.stopCause = "timed_out";
          this.stop(session, "SIGTERM");
        }, Math.max(0, input.timeoutSeconds * 1_000 - (performance.now() - session.startedAtMonotonic)));
      }
    }

    await this.waitForExit(session, yieldTimeMs);

    const snapshot = this.consume(session, input.maxOutputTokens);

    if (!isSessionActive(session.fsm.state)) this.removeSession(session.id);
    this.throwIfFailed(session, snapshot.output);

    return snapshot;
  }

  async write(input: WriteStdinInput): Promise<ProcessSnapshot> {
    const owner = this.owners.getStore();

    const session = this.getOwnedSession(
      input.workspaceId,
      input.sessionId,
      owner?.callerId ?? input.callerId ?? LOCAL_CALLER_ID,
    );

    const chars = input.chars ?? "";

    const interactionRequested =
      chars.length > 0 || input.columns !== undefined || input.rows !== undefined;

    if (session.fsm.state === "running" && !session.failure && (input.columns !== undefined || input.rows !== undefined)) {
      session.columns = terminalSize(input.columns, session.columns);
      session.rows = terminalSize(input.rows, session.rows);

      if (!session.process?.resize) {
        throw new Error(`Process session ${session.id} is not a PTY and cannot be resized.`);
      }

      session.process.resize(session.columns, session.rows);
    }

    const interruptRequested = chars.includes("\u0003") && session.fsm.state === "running" && !session.failure;

    if (interruptRequested) {
      this.stop(session, "SIGINT");
    }

    const writableChars = chars.replaceAll("\u0003", "");

    if (writableChars && session.fsm.state === "running" && !session.failure) {
      const writeInput = session.process?.write;

      if (!writeInput) {
        throw new Error(`Process session ${session.id} received its command on stdin, which is now closed, and cannot take input.`);
      }

      try {
        writeInput(writableChars);
      } catch (error) {
        this.fail(session, error);
      }
    }

    if (!session.failure && isSessionActive(session.fsm.state)) {
      const yieldTimeMs = owner !== undefined
        ? (interactionRequested
          ? boundedInteger(input.yieldTimeMs, DEFAULT_INTERACTIVE_YIELD_MS, this.codeModeMaxYieldMs)
          : input.yieldTimeMs === undefined
            ? undefined
            : boundedInteger(input.yieldTimeMs, 0, this.codeModeMaxYieldMs))
        : boundedInteger(
          input.yieldTimeMs,
          interactionRequested ? DEFAULT_INTERACTIVE_YIELD_MS : this.defaultPollYieldMs,
          this.maxYieldMs,
        );

      await this.waitForExit(session, yieldTimeMs);
    }

    const snapshot = this.consume(session, input.maxOutputTokens);

    if (!isSessionActive(session.fsm.state)) this.removeSession(session.id);
    this.throwIfFailed(session, snapshot.output);

    return snapshot;
  }

  terminate(workspaceId: string, sessionId: number, callerId = LOCAL_CALLER_ID): void {
    const session = this.getOwnedSession(
      workspaceId,
      sessionId,
      this.owners.getStore()?.callerId ?? callerId,
    );

    if (canTransition(PROCESS_SESSION_TRANSITIONS, session.fsm.state, "stop")) {
      session.stopCause = "cancelled";
      this.stop(session, "SIGTERM");
    }
  }

  /** Lists active and recently retained process sessions owned by `callerId` in `workspaceId`. */
  listOwned(workspaceId: string, callerId = LOCAL_CALLER_ID): ProcessSessionSummary[] {
    const resolvedCaller = this.owners.getStore()?.callerId ?? callerId;
    const summaries: ProcessSessionSummary[] = [];

    for (const session of this.sessions.values()) {
      if (session.workspaceId === workspaceId && session.callerId === resolvedCaller) {
        summaries.push(this.summarizeSession(session));
      }
    }

    return summaries;
  }

  /** Lifecycle of one owned process session: current state, transition count and the event behind the latest transition. */
  introspect(workspaceId: string, sessionId: number, callerId = LOCAL_CALLER_ID): FsmSnapshot<ProcessSessionState, ProcessSessionEvent> {
    return this.getOwnedSession(workspaceId, sessionId, this.owners.getStore()?.callerId ?? callerId).fsm;
  }

  /** Returns a read-only summary snapshot of one owned process session. */
  getOwnedSnapshot(workspaceId: string, sessionId: number, callerId = LOCAL_CALLER_ID): ProcessSessionSummary {
    const resolvedCaller = this.owners.getStore()?.callerId ?? callerId;

    return this.summarizeSession(this.getOwnedSession(workspaceId, sessionId, resolvedCaller));
  }

  /**
   * Reads the last `tailBytes` bytes of one owned session's output without mutating the session.
   * Cost is O(`tailBytes`) regardless of log size: one open, one fstat, one positioned read on a
   * descriptor that is closed before returning. Falls back to memory only when no log file exists.
   */
  async readOwnedLog(
    workspaceId: string,
    sessionId: number,
    callerId = LOCAL_CALLER_ID,
    tailBytes = DEFAULT_LOG_TAIL_BYTES,
  ): Promise<ProcessLogTail> {
    const resolvedCaller = this.owners.getStore()?.callerId ?? callerId;
    const session = this.getOwnedSession(workspaceId, sessionId, resolvedCaller);
    const windowBytes = Math.max(1, boundedInteger(tailBytes, DEFAULT_LOG_TAIL_BYTES, MAX_LOG_TAIL_BYTES));
    const fromFile = session.logPath ? await readLogFileTail(session.logPath, windowBytes) : undefined;

    if (fromFile && fromFile.totalBytes > 0) return fromFile;

    const peeked = session.buffer.hasOutput()
      ? session.buffer.peek(windowBytes)
      : { output: session.retainedOutput ?? "", truncated: false };

    return {
      text: peeked.output,
      totalBytes: Buffer.byteLength(peeked.output, "utf8"),
      truncated: peeked.truncated,
    };
  }

  /** Waits for one owned process session to finish, time out, or be aborted. */
  async waitOwned(
    workspaceId: string,
    sessionId: number,
    timeoutMs: number,
    callerId = LOCAL_CALLER_ID,
    signal?: AbortSignal,
  ): Promise<ProcessSessionSummary> {
    const resolvedCaller = this.owners.getStore()?.callerId ?? callerId;
    const session = this.getOwnedSession(workspaceId, sessionId, resolvedCaller);
    const waitMs = boundedInteger(timeoutMs, 0, this.codeModeMaxYieldMs);

    if (isSessionActive(session.fsm.state)) await settleWithin(session.exitPromise, waitMs, signal);

    return this.summarizeSession(session);
  }

  /** Stops every session and waits for its owned process group to be gone. */
  async shutdown(): Promise<void> {
    const sessions = [...this.sessions.values()];

    for (const session of sessions) {
      if (canTransition(PROCESS_SESSION_TRANSITIONS, session.fsm.state, "stop")) this.stop(session, "SIGTERM");
    }

    await Promise.all(sessions.map(async (session) => {
      await session.terminationPromise;
      await session.exitPromise;

      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
    }));

    this.completedSessionIds.clear();
    this.sessions.clear();
  }

  private stop(session: ProcessSession, signal: NodeJS.Signals): void {
    if (!canTransition(PROCESS_SESSION_TRANSITIONS, session.fsm.state, "stop")) return;
    session.fsm = fsmStep(PROCESS_SESSION_TRANSITIONS, session.fsm, "stop", "ProcessSession");

    if (session.deadlineTimer) {
      clearTimeout(session.deadlineTimer);
      session.deadlineTimer = undefined;
    }

    session.process?.kill(signal);
    // Escalate even if the shell exits: descendants can ignore the signal
    // and keep our pipes open. Shutdown awaits this cleanup too.
    session.terminationPromise ??= new Promise((resolve) => {
      session.resolveTermination = resolve;
      session.escalationTimer = setTimeout(() => {
        session.escalationTimer = undefined;
        session.process?.kill("SIGKILL");
        session.process?.closeStdio?.();
        session.resolveTermination = undefined;
        resolve();
      }, STOP_ESCALATION_MS);
    });
  }

  private clearEscalationTimer(session: ProcessSession): void {
    if (session.escalationTimer) {
      clearTimeout(session.escalationTimer);
      session.escalationTimer = undefined;
    }

    session.resolveTermination?.();
    session.resolveTermination = undefined;
  }

  private reapStaleLogs(): void {
    if (!this.logDir) return;
    let entries;

    try {
      entries = readdirSync(this.logDir, { withFileTypes: true });
    } catch {
      return;
    }

    const cutoff = Date.now() - this.logRetentionMs;

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(this.logDir, entry.name);

      try {
        if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {
        // Another process may have reaped it first.
      }
    }
  }

  // Best effort: a disk or stream failure disables logging for this session
  // and never fails the command it observes.
  private openSessionLog(session: ProcessSession): string | undefined {
    if (!this.logDir) return undefined;
    const path = join(this.logDir, `session-${session.id}-${session.startedAt}.log`);

    try {
      if (!this.logDirReady) {
        mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
        this.logDirReady = true;
      }

      const stream = createWriteStream(path, { flags: "a", mode: 0o600 });
      // The open is asynchronous: if it fails, stop logging and stop naming the file.
      stream.on("error", () => {
        session.logStream = undefined;
        session.logPath = undefined;
      });
      session.logStream = stream;

      return path;
    } catch {
      return undefined;
    }
  }

  private discardLog(session: ProcessSession): void {
    const logStream = session.logStream;
    const logPath = session.logPath;

    session.logStream = undefined;
    session.logPath = undefined;

    if (!logPath) return;

    const removeLog = (): void => {
      try {
        unlinkSync(logPath);
      } catch {
        // Never created or already removed.
      }
    };

    if (!logStream) {
      removeLog();

      return;
    }

    // The stream opens its file asynchronously: removing the path before the stream has closed
    // would find nothing, and the pending open would then create a file nobody reaps.
    logStream.once("close", removeLog);
    logStream.end();
  }

  private async waitForExit(session: ProcessSession, yieldTimeMs?: number): Promise<void> {
    if (session.failure) return;

    if (yieldTimeMs === 0) return;

    if (yieldTimeMs === undefined) {
      await session.exitPromise;

      return;
    }

    let timer: NodeJS.Timeout | undefined;

    try {
      await Promise.race([
        session.exitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, yieldTimeMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private createSession(input: StartCommandInput, ownerCallerId?: string): ProcessSession {
    let resolveExit = (): void => undefined;

    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const session: ProcessSession = {
      id: this.nextSessionId++,
      workspaceId: input.workspaceId,
      callerId: ownerCallerId ?? input.callerId ?? LOCAL_CALLER_ID,
      startedAt: Date.now(),
      startedAtMonotonic: performance.now(),
      columns: terminalSize(input.columns, DEFAULT_COLUMNS),
      rows: terminalSize(input.rows, DEFAULT_ROWS),
      buffer: new HeadTailBuffer(this.maxBufferCharacters),
      loggedBytes: 0,
      logTruncated: false,
      fsm: fsmStart("spawning"),
      timeoutSeconds: input.timeoutSeconds,
      errorOnFailure: input.errorOnFailure,
      exitPromise,
      resolveExit,
    };

    session.logPath = this.openSessionLog(session);

    return session;
  }

  private startPipe(session: ProcessSession, input: StartCommandInput): void {
    const shell = resolveShellCommand(input.command);
    const detached = process.platform !== "win32";
    const shellConfig = input.shellConfig;
    const commandFromStdin = shellConfig?.commandTransport === "stdin";

    const env = processEnvironment({
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
    });

    assertNoNulBytes(input);

    const child = shellConfig
      ? spawn(shellConfig.shell, [...shellConfig.args, ...(commandFromStdin ? [] : [input.command])], {
        cwd: input.cwd,
        env,
        stdio: "pipe",
        windowsHide: true,
        detached,
      })
      : spawn(input.command, {
        cwd: input.cwd,
        env,
        stdio: "pipe",
        windowsHide: true,
        detached,
        shell: shell.executable,
      });

    const closeStdio = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };

    session.process = {
      ...optionalFields(commandFromStdin ? undefined : { write: (data: string) => child.stdin.write(data) }),
      kill: (signal = "SIGTERM") => terminateProcessTree(child, signal, detached),
      resize: input.tty ? () => undefined : undefined,
      closeStdio,
    };
    // Decoding per stream keeps a multi-byte character split across chunks intact.
    child.stdout.setEncoding("utf8").on("data", (data: string) => this.append(session, data));
    child.stderr.setEncoding("utf8").on("data", (data: string) => this.append(session, data));
    // An EPIPE on stdin or a stream error must fail this session, not the server.
    child.stdin.on("error", (error) => this.fail(session, error));
    child.stdout.on("error", (error) => this.fail(session, error));
    child.stderr.on("error", (error) => this.fail(session, error));
    child.on("error", (error) => this.fail(session, error));
    child.on("close", (code, signal) => this.finish(session, code ?? undefined, signal ?? undefined));

    if (commandFromStdin) child.stdin.end(input.command);
  }

  private async startPty(session: ProcessSession, input: StartCommandInput): Promise<void> {
    let nodePty: typeof import("@lydell/node-pty");

    try {
      nodePty = await import("@lydell/node-pty");
    } catch {
      throw new Error("PTY support requires the optional @lydell/node-pty dependency.");
    }

    const shell = resolveShellCommand(input.command);
    let pty: import("@lydell/node-pty").IPty;

    assertNoNulBytes(input);

    pty = nodePty.spawn(shell.executable, shell.args, {
      cwd: input.cwd,
      env: processEnvironment({
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
      }),
      name: "xterm-256color",
      cols: session.columns,
      rows: session.rows,
    });

    const killableProcess: KillableProcess = {
      pid: pty.pid,
      kill(signal) {
        pty.kill(signal);

        return true;
      },
    };

    session.process = {
      write: (data) => pty.write(data),
      // The PTY leader starts its own process group; signal the whole group.
      kill: (signal = "SIGTERM") => terminateProcessTree(killableProcess, signal, true),
      resize: (columns, rows) => pty.resize(columns, rows),
      closeStdio: () => {
        try {
          // SAFETY: IPty implementations may expose destroy/kill without typed closeStdio.
          unsafeNarrow<{ destroy?: () => void }>(pty).destroy?.();
        } catch {
          // Best-effort PTY handle teardown.
        }
      },
    };
    pty.onData((data) => this.append(session, data));
    pty.onExit(({ exitCode, signal }) => {
      this.finish(session, exitCode, signal ? String(signal) : undefined);
    });
  }

  /** Records the exit once: a second report (a close after an error) finds the session already flushing or done. */
  private finish(session: ProcessSession, exitCode?: number, signal?: string): void {
    if (session.fsm.state === "flushing_log" || !isSessionActive(session.fsm.state)) return;

    session.fsm = fsmStep(PROCESS_SESSION_TRANSITIONS, session.fsm, session.failure ? "fail" : "exited", "ProcessSession");
    session.exitCode = exitCode;
    session.signal = signal;
    this.clearEscalationTimer(session);

    if (session.deadlineTimer) {
      clearTimeout(session.deadlineTimer);
      session.deadlineTimer = undefined;
    }

    const logStream = session.logStream;
    session.logStream = undefined;

    if (!logStream) {
      this.complete(session);

      return;
    }

    // Report the exit only once the log is complete on disk: the model may
    // read it right after seeing running=false.
    const onDone = () => this.complete(session);

    logStream.once("close", onDone);
    logStream.once("error", onDone);
    logStream.end();
  }

  private complete(session: ProcessSession): void {
    const flushed = fsmStepOrStay(PROCESS_SESSION_TRANSITIONS, session.fsm, session.failure ? "fail" : "log_flushed");

    // The log stream reports both `error` and `close`; the second report finds the session already done.
    if (flushed === session.fsm) return;

    session.fsm = flushed;

    if (session.deadlineTimer) clearTimeout(session.deadlineTimer);
    session.deadlineTimer = undefined;
    this.clearEscalationTimer(session);
    session.resolveExit();

    if (session.logPath) {
      const logPath = session.logPath;

      setTimeout(() => {
        try {
          unlinkSync(logPath);
        } catch {
          // Already reaped.
        }
      }, this.logRetentionMs).unref();
    }

    this.completedSessionIds.add(session.id);

    session.cleanupTimer = setTimeout(() => {
      this.completedSessionIds.delete(session.id);
      this.sessions.delete(session.id);
    }, this.completedSessionTtlMs);
    session.cleanupTimer.unref();

    while (this.completedSessionIds.size > this.maxCompletedSessions) {
      const oldestId = this.completedSessionIds.values().next().value;

      if (oldestId === undefined) break;
      this.removeSession(oldestId);
    }
  }

  private fail(session: ProcessSession, error: WireInput): void {
    if (session.fsm.state === "flushing_log" || !isSessionActive(session.fsm.state) || session.failure) return;
    session.failure = error instanceof Error ? error : new Error(String(error));
    this.append(session, `${session.failure.message}\n`);

    try {
      session.process?.kill("SIGKILL");
    } catch {
      // The process may already be gone.
    }

    try {
      session.process?.closeStdio?.();
    } catch {
      // Streams may already be destroyed.
    }

    this.finish(session, undefined, "SIGKILL");
  }

  private throwIfFailed(session: ProcessSession, output: string): void {
    if (!session.failure) return;

    throw new Error(`Process I/O failed: ${output || session.failure.message}`);
  }

  private append(session: ProcessSession, output: string): void {
    session.buffer.append(output);

    if (!session.logStream || session.logTruncated) return;

    const bytes = Buffer.byteLength(output, "utf8");

    if (session.loggedBytes + bytes > this.maxLogBytes) {
      session.logTruncated = true;
      session.logStream.write(`\n... session log truncated at ${this.maxLogBytes} byte limit ...\n`);

      return;
    }

    if (session.logStream.writableLength > 1024 * 1024) {
      // Drop excess log-file writes under extreme disk backpressure rather than starving heap;
      // the in-memory HeadTailBuffer continues retaining head and tail output for the caller.
      session.logTruncated = true;
      session.logStream.write("\n... session log stopped here: the disk could not keep up with the output ...\n");

      return;
    }

    session.loggedBytes += bytes;
    session.logStream.write(output);
  }

  private consume(session: ProcessSession, maxOutputTokens?: number): ProcessSnapshot {
    const limit = boundedInteger(maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 100_000);
    const maxCharacters = Math.max(256, limit * 4);
    const buffered = session.buffer.drain(maxCharacters);
    const running = isSessionActive(session.fsm.state);

    if (buffered.output) {
      const combined = session.retainedOutput ? `${session.retainedOutput}\n${buffered.output}` : buffered.output;
      session.retainedOutput = tailCharacters(combined, RETAINED_OUTPUT_CHARACTERS);
    }

    // A log that hit its size limit or was outrun by the output holds only the beginning.
    const loggedExtent = session.logTruncated
      ? `the first ${session.loggedBytes} bytes of output are`
      : `full output (${session.loggedBytes} bytes)`;

    // The model gets head and tail; this note says where the rest is, so it
    // can rg/sed -n the log instead of rerunning the command.
    const logNote = !buffered.truncated
      ? ""
      : session.logPath
        ? `\n... ${loggedExtent} logged at ${session.logPath}; use rg or sed -n on that path to inspect the omitted part ...`
        : "\n... full output was not retained on disk ...";

    return {
      sessionId: running ? session.id : undefined,
      output: buffered.output + logNote,
      outputTruncated: buffered.truncated,
      running,
      exitCode: session.exitCode,
      signal: session.signal,
      timedOut: session.stopCause === "timed_out",
      ...optionalFields(session.timeoutSeconds === undefined ? undefined : { timeoutSeconds: session.timeoutSeconds }),
      ...optionalFields(session.errorOnFailure ? { errorOnFailure: true } : undefined),
      wallTimeMs: Math.max(0, Math.round(performance.now() - session.startedAtMonotonic)),
    };
  }

  private getOwnedSession(workspaceId: string, sessionId: number, callerId: string): ProcessSession {
    const session = this.sessions.get(sessionId);

    if (!session) throw new Error(`Unknown process session: ${sessionId}`);

    if (session.workspaceId !== workspaceId) {
      throw new Error(`Process session ${sessionId} does not belong to workspace ${workspaceId}.`);
    }

    if (session.callerId !== callerId) {
      throw new Error("Process session does not exist for this caller.");
    }

    return session;
  }

  private summarizeSession(session: ProcessSession): ProcessSessionSummary {
    const running = isSessionActive(session.fsm.state);

    const timedOut = session.stopCause === "timed_out";

    const status: JobStatus = running
      ? "running"
      : session.stopCause === "cancelled"
        ? "cancelled"
        : session.failure || timedOut || (session.exitCode !== undefined && session.exitCode !== 0) || session.signal !== undefined
          ? "failed"
          : "completed";

    return {
      sessionId: session.id,
      workspaceId: session.workspaceId,
      status,
      running,
      ...optionalFields(session.exitCode !== undefined ? { exitCode: session.exitCode } : undefined),
      ...optionalFields(session.signal !== undefined ? { signal: session.signal } : undefined),
      timedOut,
      ...optionalFields(session.timeoutSeconds !== undefined ? { timeoutSeconds: session.timeoutSeconds } : undefined),
      wallTimeMs: Math.max(0, Math.round(performance.now() - session.startedAtMonotonic)),
      logAvailable: Boolean(session.logPath) || session.buffer.hasOutput() || Boolean(session.retainedOutput),
    };
  }

  private removeSession(sessionId: number): void {
    const session = this.sessions.get(sessionId);

    this.completedSessionIds.delete(sessionId);

    if (session?.cleanupTimer) clearTimeout(session.cleanupTimer);

    // Keep the session visible to shutdown until its kill escalation ends.
    if (session?.terminationPromise && isSessionActive(session.fsm.state)) {
      void session.terminationPromise.then(() => this.sessions.delete(sessionId));
    } else {
      this.sessions.delete(sessionId);
    }
  }
}
