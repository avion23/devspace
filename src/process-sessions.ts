import { optionalFields, type WireInput } from "./json-value.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { resolveShellCommand, terminateProcessTree, type KillableProcess } from "./process-platform.js";
import { canTransition, transition, type TransitionTable } from "./fsm.js";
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

const DEFAULT_EXEC_YIELD_MS = 10_000;
const DEFAULT_INTERACTIVE_YIELD_MS = 250;
const DEFAULT_POLL_YIELD_MS = 5_000;
export const MAX_PROCESS_YIELD_MS = 12_000;

// ChatGPT web has far less per-call headroom than a CLI/editor host; at 10k
// tokens a handful of build/test logs dominate the conversation. 3k tokens
// (~12 KB) still carries a command's head plus the tail where errors live,
// and the full output stays on disk (see logDir) for follow-up rg/sed.
export const DEFAULT_MAX_OUTPUT_TOKENS = 3_000;
const DEFAULT_BUFFER_CHARACTERS = 1_000_000;
const COMPLETED_SESSION_TTL_MS = 5 * 60 * 1_000;

// How long a session's full-output log survives after the process exits:
// long enough to inspect it in a follow-up call, short enough to bound disk use.
const DEFAULT_LOG_RETENTION_MS = 15 * 60 * 1_000;

// Grace between the requested signal and SIGKILL for the owned process group.
const STOP_ESCALATION_MS = 1_000;
const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const OWNER_TERMINATE_GRACE_MS = 2_000;
const OWNER_KILL_WAIT_MS = 2_000;
export const LOCAL_CALLER_ID = "devspace:local";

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
  wallTimeMs: number;
}

interface ManagedProcess {
  write(data: string): void;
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
  columns: number;
  rows: number;
  buffer: HeadTailBuffer;
  loggedBytes: number;
  logStream?: WriteStream;
  logPath?: string;
  state: ProcessSessionState;
  exitRecorded: boolean;
  exitCode?: number;
  signal?: string;
  failure?: Error;
  timeoutSeconds?: number;
  timedOut: boolean;
  deadlineTimer?: NodeJS.Timeout;
  terminationPromise?: Promise<void>;
  terminationComplete: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  cleanupTimer?: NodeJS.Timeout;
}

interface ProcessSessionManagerOptions {
  maxBufferCharacters?: number;
  completedSessionTtlMs?: number;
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
  return Array.from(value).length;
}

function sliceCodePoints(value: string, start: number, end?: number): string {
  return Array.from(value).slice(start, end).join("");
}

function takeHead(value: string, count: number): string {
  if (count <= 0) return "";

  return sliceCodePoints(value, 0, count);
}

function takeTail(value: string, count: number): string {
  if (count <= 0) return "";
  const characters = Array.from(value);

  return characters.slice(Math.max(0, characters.length - count)).join("");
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
  private head = "";
  private tail = "";
  private totalCharacters = 0;

  constructor(private readonly maxCharacters: number) {
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
      throw new Error("Head/tail buffer limit must be a positive integer.");
    }
  }

  append(output: string): void {
    if (!output) return;

    const previousTotal = this.totalCharacters;
    this.totalCharacters += codePointLength(output);

    if (this.totalCharacters <= this.maxCharacters) {
      this.head += output;

      return;
    }

    const budget = splitBudget(this.maxCharacters);

    if (previousTotal <= this.maxCharacters) {
      const fullOutput = this.head + output;
      this.head = takeHead(fullOutput, budget.head);
      this.tail = takeTail(fullOutput, budget.tail);

      return;
    }

    this.tail = takeTail(this.tail + output, budget.tail);
  }

  hasOutput(): boolean {
    return this.totalCharacters > 0;
  }

  drain(maxCharacters: number): TruncatedOutput {
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
      throw new Error("Output limit must be a positive integer.");
    }

    const omittedByBuffer = Math.max(
      0,
      this.totalCharacters - codePointLength(this.head) - codePointLength(this.tail),
    );

    const retained = formatHeadTail(this.head, this.tail, omittedByBuffer);
    const output = truncateOutput(retained, maxCharacters);
    const truncated = omittedByBuffer > 0 || output.truncated;

    this.head = "";
    this.tail = "";
    this.totalCharacters = 0;

    return { output: output.output, truncated };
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

/**
 * Groups the commands started on behalf of one caller, such as a Code Mode script.
 * Commands are adopted as soon as they spawn, so terminate() also covers a command
 * whose exec_command call has not returned its session ID yet.
 */
export class ProcessOwner {
  private readonly sessions = new Set<ProcessSession>();
  private terminated = false;

  constructor(readonly callerId = LOCAL_CALLER_ID) {}

  get isTerminated(): boolean {
    return this.terminated;
  }

  adopt(session: ProcessSession): void {
    this.sessions.add(session);
    void session.exitPromise.then(() => this.sessions.delete(session));

    if (this.terminated && isSessionActive(session.state)) session.process?.kill("SIGTERM");
  }

  /**
   * Stops every adopted command. Resolves with how many commands were killed
   * but never confirmed their exit: a descendant that left the process group
   * (e.g. via setsid) can keep inherited output open indefinitely, so the
   * final wait is bounded and reported instead of treated as success.
   */
  async terminate(): Promise<number> {
    this.terminated = true;
    const running = [...this.sessions].filter((session) => isSessionActive(session.state));

    for (const session of running) session.process?.kill("SIGTERM");

    if (await allExitWithin(running, OWNER_TERMINATE_GRACE_MS)) return 0;

    for (const session of running) if (isSessionActive(session.state)) session.process?.kill("SIGKILL");
    await allExitWithin(running, OWNER_KILL_WAIT_MS);

    return running.filter((session) => isSessionActive(session.state)).length;
  }
}

export class ProcessSessionManager {
  private readonly sessions = new Map<number, ProcessSession>();
  private readonly owners = new AsyncLocalStorage<ProcessOwner>();
  private readonly maxBufferCharacters: number;
  private readonly completedSessionTtlMs: number;
  private readonly logDir?: string;
  private readonly logRetentionMs: number;
  private logDirReady = false;
  private nextSessionId = 1;

  constructor(options: ProcessSessionManagerOptions = {}) {
    this.maxBufferCharacters = options.maxBufferCharacters ?? DEFAULT_BUFFER_CHARACTERS;
    this.completedSessionTtlMs = options.completedSessionTtlMs ?? COMPLETED_SESSION_TTL_MS;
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
    const owner = this.owners.getStore();

    if (owner?.isTerminated) throw new Error("The caller that owns this command was stopped.");
    // Validate before spawning: rejected limits must not leave a child behind.
    const yieldTimeMs = boundedInteger(input.yieldTimeMs, DEFAULT_EXEC_YIELD_MS, MAX_PROCESS_YIELD_MS);
    boundedInteger(input.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 100_000);

    if (input.timeoutSeconds !== undefined && (!Number.isFinite(input.timeoutSeconds) || input.timeoutSeconds <= 0)) {
      throw new Error("Execution timeout must be positive and finite.");
    }

    const session = this.createSession(input, owner?.callerId);
    this.sessions.set(session.id, session);

    try {
      if (input.tty && process.platform !== "win32") await this.startPty(session, input);
      else this.startPipe(session, input);
    } catch (error) {
      if (canTransition(PROCESS_SESSION_TRANSITIONS, session.state, "spawn_failed")) {
        session.state = transition(PROCESS_SESSION_TRANSITIONS, session.state, "spawn_failed", "ProcessSession");
      }

      this.discardLog(session);
      this.sessions.delete(session.id);
      throw error;
    }

    if (canTransition(PROCESS_SESSION_TRANSITIONS, session.state, "spawned")) {
      session.state = transition(PROCESS_SESSION_TRANSITIONS, session.state, "spawned", "ProcessSession");
    }

    owner?.adopt(session);

    if (input.timeoutSeconds !== undefined) {
      session.timeoutSeconds = input.timeoutSeconds;

      if (session.state === "running") {
        session.deadlineTimer = setTimeout(() => {
          if (session.state !== "running") return;
          session.timedOut = true;
          this.stop(session, "SIGTERM");
        }, Math.max(0, input.timeoutSeconds * 1_000 - (Date.now() - session.startedAt)));
      }
    }

    await this.waitForExit(session, yieldTimeMs);

    const snapshot = this.consume(session, input.maxOutputTokens);

    if (!isSessionActive(session.state)) this.removeSession(session.id);
    this.throwIfFailed(session, snapshot.output);

    return snapshot;
  }

  async write(input: WriteStdinInput): Promise<ProcessSnapshot> {
    const session = this.getOwnedSession(
      input.workspaceId,
      input.sessionId,
      this.owners.getStore()?.callerId ?? input.callerId ?? LOCAL_CALLER_ID,
    );

    const chars = input.chars ?? "";

    const interactionRequested =
      chars.length > 0 || input.columns !== undefined || input.rows !== undefined;

    if (session.state === "running" && !session.failure && (input.columns !== undefined || input.rows !== undefined)) {
      session.columns = terminalSize(input.columns, session.columns);
      session.rows = terminalSize(input.rows, session.rows);

      if (!session.process?.resize) {
        throw new Error(`Process session ${session.id} is not a PTY and cannot be resized.`);
      }

      session.process.resize(session.columns, session.rows);
    }

    const interruptRequested = chars.includes("\u0003") && session.state === "running" && !session.failure;

    if (interruptRequested) {
      this.stop(session, "SIGINT");
    }

    const writableChars = chars.replaceAll("\u0003", "");

    if (writableChars && session.state === "running" && !session.failure) {
      try {
        session.process?.write(writableChars);
      } catch (error) {
        this.fail(session, error);
      }
    }

    if ((session.failure || interactionRequested || !session.buffer.hasOutput()) && isSessionActive(session.state)) {
      const fallback = interactionRequested ? DEFAULT_INTERACTIVE_YIELD_MS : DEFAULT_POLL_YIELD_MS;
      const yieldTimeMs = boundedInteger(input.yieldTimeMs, fallback, MAX_PROCESS_YIELD_MS);
      await this.waitForExit(session, yieldTimeMs);
    }

    const snapshot = this.consume(session, input.maxOutputTokens);

    if (!isSessionActive(session.state)) this.removeSession(session.id);
    this.throwIfFailed(session, snapshot.output);

    return snapshot;
  }

  terminate(workspaceId: string, sessionId: number, callerId = LOCAL_CALLER_ID): void {
    const session = this.getOwnedSession(
      workspaceId,
      sessionId,
      this.owners.getStore()?.callerId ?? callerId,
    );

    if (canTransition(PROCESS_SESSION_TRANSITIONS, session.state, "stop")) this.stop(session, "SIGTERM");
  }

  /** Stops every session and waits for its owned process group to be gone. */
  async shutdown(): Promise<void> {
    const sessions = [...this.sessions.values()];

    for (const session of sessions) {
      if (canTransition(PROCESS_SESSION_TRANSITIONS, session.state, "stop")) this.stop(session, "SIGTERM");
    }

    await Promise.all(sessions.map(async (session) => {
      await session.terminationPromise;
      await session.exitPromise;

      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
    }));

    this.sessions.clear();
  }

  private stop(session: ProcessSession, signal: NodeJS.Signals): void {
    if (!canTransition(PROCESS_SESSION_TRANSITIONS, session.state, "stop")) return;
    session.state = transition(PROCESS_SESSION_TRANSITIONS, session.state, "stop", "ProcessSession");

    if (session.deadlineTimer) {
      clearTimeout(session.deadlineTimer);
      session.deadlineTimer = undefined;
    }

    session.process?.kill(signal);
    // Escalate even if the shell exits: descendants can ignore the signal
    // and keep our pipes open. Shutdown awaits this cleanup too.
    session.terminationPromise ??= new Promise((resolve) => {
      setTimeout(() => {
        session.process?.kill("SIGKILL");
        session.process?.closeStdio?.();
        session.terminationComplete = true;
        resolve();
        this.maybeBeginLogFlush(session);
      }, STOP_ESCALATION_MS);
    });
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
    session.logStream?.end();
    session.logStream = undefined;

    if (!session.logPath) return;

    try {
      unlinkSync(session.logPath);
    } catch {
      // Never created or already removed.
    }
  }

  private async waitForExit(session: ProcessSession, yieldTimeMs: number): Promise<void> {
    if (session.failure) return;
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
      columns: terminalSize(input.columns, DEFAULT_COLUMNS),
      rows: terminalSize(input.rows, DEFAULT_ROWS),
      buffer: new HeadTailBuffer(this.maxBufferCharacters),
      loggedBytes: 0,
      state: "spawning",
      exitRecorded: false,
      timedOut: false,
      terminationComplete: false,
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
      write: (data) => child.stdin.write(data),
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
    };
    pty.onData((data) => this.append(session, data));
    pty.onExit(({ exitCode, signal }) => {
      this.finish(session, exitCode, signal === 0 ? undefined : String(signal));
    });
  }

  private finish(session: ProcessSession, exitCode?: number, signal?: string): void {
    if (session.exitRecorded || session.state === "flushing_log" || !isSessionActive(session.state)) return;
    session.exitRecorded = true;
    session.exitCode = exitCode;
    session.signal = signal;
    this.maybeBeginLogFlush(session);
  }

  private maybeBeginLogFlush(session: ProcessSession): void {
    if (!session.exitRecorded) return;

    if (session.state === "stopping" && !session.terminationComplete) return;

    const event: ProcessSessionEvent = session.failure ? "fail" : "exited";

    if (!canTransition(PROCESS_SESSION_TRANSITIONS, session.state, event)) return;
    session.state = transition(PROCESS_SESSION_TRANSITIONS, session.state, event, "ProcessSession");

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
    const event: ProcessSessionEvent = session.failure ? "fail" : "log_flushed";

    if (!canTransition(PROCESS_SESSION_TRANSITIONS, session.state, event)) return;
    session.state = transition(PROCESS_SESSION_TRANSITIONS, session.state, event, "ProcessSession");

    if (session.deadlineTimer) clearTimeout(session.deadlineTimer);
    session.deadlineTimer = undefined;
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

    session.cleanupTimer = setTimeout(
      () => this.sessions.delete(session.id),
      this.completedSessionTtlMs,
    );
    session.cleanupTimer.unref();
  }

  private fail(session: ProcessSession, error: WireInput): void {
    if (session.state === "flushing_log" || !isSessionActive(session.state) || session.failure) return;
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

    if (session.logStream) {
      session.loggedBytes += Buffer.byteLength(output, "utf8");
      session.logStream.write(output);
    }
  }

  private consume(session: ProcessSession, maxOutputTokens?: number): ProcessSnapshot {
    const limit = boundedInteger(maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 100_000);
    const maxCharacters = Math.max(256, limit * 4);
    const buffered = session.buffer.drain(maxCharacters);
    const running = isSessionActive(session.state);

    // The model gets head and tail; this note says where the rest is, so it
    // can rg/sed -n the log instead of rerunning the command.
    const logNote = !buffered.truncated
      ? ""
      : session.logPath
        ? `\n... full output (${session.loggedBytes} bytes) logged at ${session.logPath}; use rg or sed -n on that path to inspect the omitted part ...`
        : "\n... full output was not retained on disk ...";

    return {
      sessionId: running ? session.id : undefined,
      output: buffered.output + logNote,
      outputTruncated: buffered.truncated,
      running,
      exitCode: session.exitCode,
      signal: session.signal,
      timedOut: session.timedOut,
      ...optionalFields(session.timeoutSeconds === undefined ? undefined : { timeoutSeconds: session.timeoutSeconds }),
      wallTimeMs: Date.now() - session.startedAt,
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

  private removeSession(sessionId: number): void {
    const session = this.sessions.get(sessionId);

    if (session?.cleanupTimer) clearTimeout(session.cleanupTimer);

    // Keep the session visible to shutdown until its kill escalation ends.
    if (session?.terminationPromise) {
      void session.terminationPromise.then(() => this.sessions.delete(sessionId));
    } else {
      this.sessions.delete(sessionId);
    }
  }
}
