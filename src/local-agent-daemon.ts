import { isObjectValue, isJsonString, optionalFields } from "./json-value.js";
import type { WireInput, JsonObject } from "./json-value.js";
import { timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { FORK_REVISION } from "./fork-revision.js";
import { DEVSPACE_VERSION } from "./version.js";
import {
  AgentDaemonBusyError,
  AgentDaemonInternalError,
  AgentDaemonInvalidRequestError,
  AgentDaemonProtocolMismatchError,
  AgentDaemonTimeoutError,
  AgentDaemonUnauthorizedError,
  AgentDaemonUnavailableError,
  isLocalAgentError,
  toAgentErrorPayload,
} from "./local-agent-errors.js";
import {
  LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
  LocalAgentDaemonLock,
  ensureLocalAgentDaemonStateDir,
  ensureLocalAgentDaemonSecret,
  localAgentDaemonPaths,
  removeLocalAgentDaemonFiles,
  type LocalAgentDaemonPaths,
} from "./local-agent-daemon-lifecycle.js";
import {
  decodeLocalAgentDaemonRequest,
  encodeLocalAgentDaemonResponse,
  type LocalAgentDaemonRequest,
  type LocalAgentDaemonErrorPayload,
  type LocalAgentDaemonStatus,
  LocalAgentDaemonProtocolError,
} from "./local-agent-daemon-protocol.js";
import type { Result } from "better-result";
import type {
  AgentContinueError,
  AgentListError,
  AgentLookupError,
  AgentStartError,
  AgentEventsError,
  AgentStopError,
  AgentWaitError,
  LocalAgentTurnEvents,
  LocalAgentTurnEventsQuery,
  LocalAgentWaitResult,
  RunOverrides,
  StartLocalAgentInput,
} from "./local-agent-manager.js";
import type { LocalAgentRecord, LocalAgentWorkspaceScope } from "./local-agent-store.js";
import { WORKFLOWS_ENV } from "./workflow-flag.js";
import { WORKFLOWS_UNAVAILABLE, WorkflowError, type WorkflowCall, type WorkflowEvent, type WorkflowRun, type WorkflowRunInput } from "./workflow-types.js";
import { canTransition, transition, type TransitionTable } from "./fsm.js";

export type DaemonState = "unstarted" | "starting" | "ready" | "stopping" | "stopped";

export type DaemonEvent = "start" | "ready" | "start_failed" | "stop" | "stopped";

export const DAEMON_TRANSITIONS: TransitionTable<DaemonState, DaemonEvent> = {
  unstarted: { start: "starting", stop: "stopped" },
  starting: { ready: "ready", start_failed: "unstarted", stop: "stopping" },
  ready: { stop: "stopping" },
  stopping: { stopped: "stopped" },
  stopped: {},
};

const MAX_REQUEST_BYTES = 512 * 1024;

/** Recorded in daemon_stopping so every stop in agentd.log says why. */
export type LocalAgentDaemonStopReason = "idle_timeout" | "stop_requested" | "SIGINT" | "SIGTERM";

const DEFAULT_DAEMON_IDLE_SHUTDOWN_MS = 30_000;
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 1_000;
const DEFAULT_REQUEST_READ_TIMEOUT_MS = 5_000;
const DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS = 10_000;

export interface LocalAgentDaemonManager {
  start(input: StartLocalAgentInput): Promise<Result<LocalAgentRecord, AgentStartError>>;
  continue(agentId: string, prompt: string, overrides: RunOverrides | undefined, scope: LocalAgentWorkspaceScope): Promise<Result<LocalAgentRecord, AgentContinueError>>;
  get(agentId: string, scope: LocalAgentWorkspaceScope): Result<LocalAgentRecord, AgentLookupError>;
  list(scope: LocalAgentWorkspaceScope): Result<LocalAgentRecord[], AgentListError>;
  wait(
    agentIds: readonly string[],
    scope: LocalAgentWorkspaceScope,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<Result<LocalAgentWaitResult[], AgentWaitError>>;
  stop(agentId: string, scope: LocalAgentWorkspaceScope): Promise<Result<LocalAgentRecord, AgentStopError>>;
  events(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
    query?: LocalAgentTurnEventsQuery,
  ): Result<LocalAgentTurnEvents, AgentEventsError>;
  evictIdle(now?: number): Promise<void>;
  close(): Promise<void>;
  readonly activeTurnCount: number;
  readonly runtimeCount: number;
}

export interface LocalAgentDaemonWorkflowManager {
  run(input: WorkflowRunInput): Promise<WorkflowRun>;
  get(id: string, scope: LocalAgentWorkspaceScope): WorkflowRun;
  list(scope: LocalAgentWorkspaceScope): WorkflowRun[];
  wait(id: string, scope: LocalAgentWorkspaceScope, timeoutMs?: number, signal?: AbortSignal): Promise<WorkflowRun>;
  calls(id: string, scope: LocalAgentWorkspaceScope): WorkflowCall[];
  call(id: string, index: number, scope: LocalAgentWorkspaceScope): WorkflowCall;
  events(id: string, scope: LocalAgentWorkspaceScope, after?: number): WorkflowEvent[];
  cancel(id: string, scope: LocalAgentWorkspaceScope): Promise<WorkflowRun>;
  close(): Promise<void>;
  readonly activeRunCount: number;
}

export interface LocalAgentDaemonOptions {
  stateDir: string;
  manager: LocalAgentDaemonManager;
  workflows?: LocalAgentDaemonWorkflowManager;
  configRevision: string;
  idleShutdownMs?: number;
  idleCheckIntervalMs?: number;
  requestReadTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  now?: () => number;
  paths?: LocalAgentDaemonPaths;
  onLockAcquired?: () => void | Promise<void>;
  onClosed?: () => void;
  sandboxFallback?: "fail" | "worktree-embedded";
  getSandboxProbeState?: () => NonNullable<LocalAgentDaemonStatus["sandboxProbe"]>;
}

export class LocalAgentDaemon {
  readonly paths: LocalAgentDaemonPaths;
  private readonly manager: LocalAgentDaemonManager;
  private readonly workflows?: LocalAgentDaemonWorkflowManager;
  private readonly configRevision: string;
  private readonly lock: LocalAgentDaemonLock;
  private readonly idleShutdownMs: number;
  private readonly idleCheckIntervalMs: number;
  private readonly requestReadTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly now: () => number;
  private readonly onLockAcquired?: () => void | Promise<void>;
  private readonly onClosed?: () => void;
  private readonly sandboxFallback: "fail" | "worktree-embedded";
  private readonly getSandboxProbeState?: () => NonNullable<LocalAgentDaemonStatus["sandboxProbe"]>;
  private readonly sockets = new Set<Socket>();
  private server?: NetServer;
  private idleTimer?: NodeJS.Timeout;
  private idleSince?: number;
  private state: DaemonState = "unstarted";
  private startPromise?: Promise<LocalAgentDaemonStatus>;
  private closePromise?: Promise<void>;
  private startedAt?: string;
  private activeTurnRequests = 0;
  private authToken?: string;
  private ownsLock = false;

  constructor(options: LocalAgentDaemonOptions) {
    this.paths = options.paths ?? localAgentDaemonPaths(options.stateDir);
    this.manager = options.manager;
    this.workflows = options.workflows;
    this.configRevision = options.configRevision;
    this.lock = new LocalAgentDaemonLock(this.paths);
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_DAEMON_IDLE_SHUTDOWN_MS;
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_INTERVAL_MS;
    this.requestReadTimeoutMs = options.requestReadTimeoutMs ?? DEFAULT_REQUEST_READ_TIMEOUT_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.onLockAcquired = options.onLockAcquired;
    this.onClosed = options.onClosed;
    this.sandboxFallback = options.sandboxFallback ?? "fail";
    this.getSandboxProbeState = options.getSandboxProbeState;

    if (!Number.isFinite(this.idleShutdownMs) || this.idleShutdownMs < 0) {
      throw new Error("Agent daemon idle shutdown must be a non-negative finite duration.");
    }

    if (!Number.isFinite(this.requestReadTimeoutMs) || this.requestReadTimeoutMs <= 0) {
      throw new Error("Agent daemon request read timeout must be a positive finite duration.");
    }

    if (!Number.isFinite(this.shutdownTimeoutMs) || this.shutdownTimeoutMs < 0) {
      throw new Error("Agent daemon shutdown timeout must be a non-negative finite duration.");
    }
  }

  async start(): Promise<LocalAgentDaemonStatus> {
    if (this.state === "ready") return this.status();

    if (this.state === "starting" && this.startPromise) return this.startPromise;

    if (this.state === "stopping" || this.state === "stopped") {
      throw new Error("Local agent daemon is stopping or stopped and cannot be started.");
    }

    this.state = transition(DAEMON_TRANSITIONS, this.state, "start", "LocalAgentDaemon");

    const attempt = (async () => {
      ensureLocalAgentDaemonStateDir(this.paths.stateDir);
      let lockAcquired = false;

      try {
        this.lock.acquire();
        lockAcquired = true;
        this.ownsLock = true;
        this.authToken = ensureLocalAgentDaemonSecret(this.paths);
        await this.onLockAcquired?.();

        if (this.state !== "starting") {
          throw new Error("Local agent daemon was stopped during startup.");
        }

        if (process.platform !== "win32") rmSync(this.paths.socketPath, { force: true });
        const server = createServer((socket) => this.handleConnection(socket));
        this.server = server;
        await listen(server, this.paths.endpoint);

        if (this.state !== "starting") {
          throw new Error("Local agent daemon was stopped during startup.");
        }

        if (process.platform !== "win32") chmodSync(this.paths.socketPath, 0o600);
        this.startedAt = new Date(this.now()).toISOString();
        this.state = transition(DAEMON_TRANSITIONS, this.state, "ready", "LocalAgentDaemon");
        this.idleTimer = setInterval(() => {
          void this.maintainIdle().catch((error) => {
            writeLocalAgentDaemonLog(this.paths, "warn", "daemon_idle_check_failed", {
              error: errorMessage(error),
            });
          });
        }, this.idleCheckIntervalMs);
        this.idleTimer.unref();
        writeLocalAgentDaemonLog(this.paths, "info", "daemon_started", { pid: process.pid });

        return this.status();
      } catch (error) {
        // Tear down everything this attempt created while it still owns the
        // lock; releasing first would let a new daemon publish files we delete.
        if (this.idleTimer) {
          clearInterval(this.idleTimer);
          this.idleTimer = undefined;
        }

        for (const socket of this.sockets) socket.destroy();
        this.sockets.clear();
        await closeServer(this.server).catch(() => undefined);
        this.server = undefined;
        this.startedAt = undefined;
        this.authToken = undefined;

        if (lockAcquired) {
          try {
            removeLocalAgentDaemonFiles(this.paths);
          } catch {
            // A cleanup failure must not replace the startup failure.
          } finally {
            this.ownsLock = false;
            this.lock.release();
          }
        }

        if (canTransition(DAEMON_TRANSITIONS, this.state, "start_failed")) {
          this.state = transition(DAEMON_TRANSITIONS, this.state, "start_failed", "LocalAgentDaemon");
        }

        throw error;
      } finally {
        this.startPromise = undefined;
      }
    })();

    this.startPromise = attempt;

    return attempt;
  }

  status(): LocalAgentDaemonStatus {
    if (!this.startedAt) throw new Error("Local agent daemon is not started.");

    return {
      version: `${DEVSPACE_VERSION}-${FORK_REVISION}`,
      state: this.state === "stopping" || this.state === "stopped" ? "stopping" : "ready",
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      pid: process.pid,
      endpoint: this.paths.endpoint,
      startedAt: this.startedAt,
      activeTurns: this.manager.activeTurnCount,
      activeWorkflows: this.workflows?.activeRunCount ?? 0,
      runtimeCount: this.manager.runtimeCount,
      clientConnections: this.sockets.size,
      sandboxFallback: this.sandboxFallback,
      ...optionalFields(this.getSandboxProbeState ? { sandboxProbe: this.getSandboxProbeState() } : undefined),
    };
  }

  async close(reason: LocalAgentDaemonStopReason = "stop_requested"): Promise<void> {
    if (this.closePromise) return this.closePromise;

    if (this.state === "stopped") return;

    if (this.state === "unstarted") {
      this.state = transition(DAEMON_TRANSITIONS, this.state, "stop", "LocalAgentDaemon");
      this.closePromise = Promise.resolve();

      return this.closePromise;
    }

    const inFlightStart = this.startPromise;

    if (canTransition(DAEMON_TRANSITIONS, this.state, "stop")) {
      this.state = transition(DAEMON_TRANSITIONS, this.state, "stop", "LocalAgentDaemon");
    }

    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }

    this.closePromise = (async () => {
      if (inFlightStart) await inFlightStart.catch(() => undefined);

      writeLocalAgentDaemonLog(this.paths, "info", "daemon_stopping", {
        reason,
        activeTurns: this.manager.activeTurnCount,
        runtimeCount: this.manager.runtimeCount,
      });

      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      // One budget covers every phase (the entrypoint's force-exit timer uses the same value).
      // Workflows get half so aborted runs that stall in agent stop cannot starve the agent manager.
      const deadline = Date.now() + this.shutdownTimeoutMs;
      const remaining = () => Math.max(0, deadline - Date.now());
      const serverResult = await settled(withTimeout(closeServer(this.server), remaining(), "daemon socket shutdown"));

      const workflowResult = this.workflows
        ? await settled(withTimeout(this.workflows.close(), Math.min(remaining(), this.shutdownTimeoutMs / 2), "workflow manager shutdown"))
        : undefined;

      const managerResult = await settled(withTimeout(this.manager.close(), remaining(), "daemon manager shutdown"));

      if (serverResult.status === "rejected") {
        writeLocalAgentDaemonLog(this.paths, "warn", "daemon_socket_close_failed", {
          error: errorMessage(serverResult.reason),
        });
      }

      if (managerResult.status === "rejected") {
        writeLocalAgentDaemonLog(this.paths, "warn", "daemon_manager_close_failed", {
          error: errorMessage(managerResult.reason),
        });
      }

      if (workflowResult?.status === "rejected") {
        writeLocalAgentDaemonLog(this.paths, "warn", "workflow_manager_close_failed", {
          error: errorMessage(workflowResult.reason),
        });
      }

      if (this.ownsLock) {
        removeLocalAgentDaemonFiles(this.paths);
        this.ownsLock = false;
        this.lock.release();
      }

      writeLocalAgentDaemonLog(this.paths, "info", "daemon_stopped", {});
      this.server = undefined;
      this.authToken = undefined;

      if (canTransition(DAEMON_TRANSITIONS, this.state, "stopped")) {
        this.state = transition(DAEMON_TRANSITIONS, this.state, "stopped", "LocalAgentDaemon");
      }

      this.onClosed?.();
    })();

    return this.closePromise;
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    const disconnected = new AbortController();
    socket.setEncoding("utf8");
    let buffer = "";
    let handled = false;

    const requestTimer = setTimeout(() => {
      if (handled) return;
      handled = true;
      this.writeError(socket, "", toAgentErrorPayload(new AgentDaemonTimeoutError({
        code: "DAEMON_TIMEOUT",
        message: "Timed out waiting for a complete daemon request.",
        retryable: true,
        operation: "request",
      })));
      socket.destroy();
    }, this.requestReadTimeoutMs);

    requestTimer.unref();
    socket.on("data", (chunk: string | Buffer) => {
      if (handled) return;
      buffer += chunk.toString();

      if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_BYTES) {
        handled = true;
        this.writeError(socket, "", toAgentErrorPayload(new AgentDaemonInvalidRequestError({
          code: "DAEMON_INVALID_REQUEST",
          message: "Daemon request is too large.",
          retryable: false,
          operation: "request",
        })));

        return;
      }

      const newline = buffer.indexOf("\n");

      if (newline === -1) return;
      handled = true;
      clearTimeout(requestTimer);
      const line = buffer.slice(0, newline);
      void this.handleLine(socket, line, disconnected.signal);
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      disconnected.abort();
      this.sockets.delete(socket);
    });
    socket.on("error", () => clearTimeout(requestTimer));
  }

  private async handleLine(socket: Socket, line: string, signal: AbortSignal): Promise<void> {
    let requestId = "";

    try {
      let parsed: unknown;

      try {
        parsed = JSON.parse(line);
      } catch (cause) {
        throw new LocalAgentDaemonProtocolError("INVALID_REQUEST", "Daemon request is not valid JSON.", { cause });
      }

      requestId = readRequestId(parsed);
      const request = decodeLocalAgentDaemonRequest(parsed);
      const response = await this.dispatch(request, signal);
      socket.end(encodeLocalAgentDaemonResponse({
        requestId: request.requestId,
        protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
        ok: true,
        result: response,
      }));

      if (request.method === "daemon.stop") setImmediate(() => { void this.close(); });
    } catch (error) {
      this.writeError(socket, requestId, daemonErrorPayload(error));
    }
  }

  private async dispatch(request: LocalAgentDaemonRequest, signal: AbortSignal): Promise<WireInput> {
    if (request.protocolVersion !== LOCAL_AGENT_DAEMON_PROTOCOL_VERSION) {
      throw new LocalAgentDaemonProtocolError(
        "PROTOCOL_MISMATCH",
        `Unsupported daemon protocol version ${request.protocolVersion}; expected ${LOCAL_AGENT_DAEMON_PROTOCOL_VERSION}.`,
      );
    }

    this.assertAuthenticated(request.authToken);

    if (request.method === "hello" && !request.configRevision) {
      throw new LocalAgentDaemonProtocolError(
        "INVALID_REQUEST",
        "Daemon hello requires a provider configuration revision.",
      );
    }

    if (this.state !== "ready" && request.method !== "hello" && request.method !== "daemon.status") {
      throw new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation: request.method,
        retryable: true,
        message: "Local agent daemon is stopping.",
      });
    }

    switch (request.method) {
      case "hello":
        return {
          status: this.status(),
          configMatches: request.configRevision === this.configRevision,
        };
      case "agent.start":
        return this.runTurnRequest(() => this.manager.start(request.params));
      case "agent.continue":
        return this.runTurnRequest(() => this.manager.continue(
          request.params.id,
          request.params.prompt,
          request.params.overrides,
          request.params.scope,
        ));
      case "agent.get":
        return unwrapManagerResult(this.manager.get(request.params.id, request.params.scope));
      case "agent.list":
        return unwrapManagerResult(this.manager.list(request.params));
      case "agent.wait":
        return unwrapManagerResult(await this.manager.wait(
          request.params.ids,
          request.params.scope,
          request.params.timeoutMs,
          signal,
        ));
      case "agent.stop":
        return unwrapManagerResult(await this.manager.stop(
          request.params.id,
          request.params.scope,
        ));
      case "agent.events":
        return unwrapManagerResult(this.manager.events(request.params.id, request.params.scope, {
          turnId: request.params.turnId,
          afterSeq: request.params.afterSeq,
        }));
      case "workflow.run":
        return this.runWorkflowRequest(() => this.requireWorkflows().run(request.params));
      case "workflow.get":
        return this.requireWorkflows().get(request.params.id, request.params.scope);
      case "workflow.list":
        return this.requireWorkflows().list(request.params);
      case "workflow.wait":
        return this.requireWorkflows().wait(
          request.params.id,
          request.params.scope,
          request.params.timeoutMs,
          signal,
        );
      case "workflow.calls":
        return this.requireWorkflows().calls(request.params.id, request.params.scope);
      case "workflow.call":
        return this.requireWorkflows().call(request.params.id, request.params.index, request.params.scope);
      case "workflow.events":
        return this.requireWorkflows().events(request.params.id, request.params.scope, request.params.after);
      case "workflow.cancel":
        return this.runWorkflowRequest(() => this.requireWorkflows().cancel(request.params.id, request.params.scope));
      case "daemon.status":
        return this.status();
      case "daemon.stop":
        if (request.params.ifIdle) {
          if (this.activeTurnRequests > 0 || this.manager.activeTurnCount > 0 || (this.workflows?.activeRunCount ?? 0) > 0) {
            throw new AgentDaemonBusyError({
              code: "DAEMON_BUSY",
              operation: "daemon.stop",
              retryable: true,
              activeTurns: this.manager.activeTurnCount,
              message: "Local agent daemon has active turns or workflows; retry after they finish, or stop it with --force.",
            });
          }
        }

        if (canTransition(DAEMON_TRANSITIONS, this.state, "stop")) {
          this.state = transition(DAEMON_TRANSITIONS, this.state, "stop", "LocalAgentDaemon");
        }

        return this.status();
      case "daemon.logs":
        return readLocalAgentDaemonLogs(this.paths, request.params.lines);
    }
  }

  private async runTurnRequest<T>(
    operation: () => Promise<Result<T, WireInput>>,
  ): Promise<T> {
    this.activeTurnRequests += 1;

    try {
      return unwrapManagerResult(await operation());
    } finally {
      this.activeTurnRequests -= 1;
    }
  }

  private async runWorkflowRequest<T>(operation: () => Promise<T>): Promise<T> {
    this.activeTurnRequests += 1;

    try {
      return await operation();
    } finally {
      this.activeTurnRequests -= 1;
    }
  }

  private requireWorkflows(): LocalAgentDaemonWorkflowManager {
    if (!this.workflows) throw new WorkflowError(
      WORKFLOWS_UNAVAILABLE,
      `Workflows are experimental and disabled in this daemon. Set ${WORKFLOWS_ENV}=1 and restart it with \`devspace agents daemon stop\`.`,
    );

    return this.workflows;
  }

  private writeError(socket: Socket, requestId: string, error: LocalAgentDaemonErrorPayload): void {
    socket.end(encodeLocalAgentDaemonResponse({
      requestId,
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      ok: false,
      error,
    }), () => socket.destroy());
  }

  private assertAuthenticated(authToken: string): void {
    const expected = this.authToken;

    if (!expected || !safeEqual(authToken, expected)) {
      throw new LocalAgentDaemonProtocolError("UNAUTHORIZED", "Invalid local agent daemon credentials.");
    }
  }

  private async maintainIdle(): Promise<void> {
    await this.manager.evictIdle(this.now());

    if (this.state !== "ready" || this.manager.activeTurnCount > 0 || this.manager.runtimeCount > 0
      || (this.workflows?.activeRunCount ?? 0) > 0 || this.sockets.size > 0) {
      this.idleSince = undefined;

      return;
    }

    const now = this.now();
    this.idleSince ??= now;

    if (now - this.idleSince >= this.idleShutdownMs) await this.close("idle_timeout");
  }
}

async function listen(server: NetServer, endpoint: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };

    const onListening = () => {
      server.off("error", onError);
      resolve();
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
}

async function closeServer(server: NetServer | undefined): Promise<void> {
  if (!server) return;

  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  if (timeoutMs === 0) {
    throw new Error(`${operation} timed out.`);
  }

  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${operation} timed out.`)), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settled<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  try {
    return { status: "fulfilled", value: await promise };
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

function safeEqual(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);

  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function readRequestId(value: WireInput): string {
  if (!value || !isObjectValue(value) || Array.isArray(value)) return "";
  // SAFETY: The surrounding checks or construction already match this type.
  const requestId = (value as JsonObject).requestId;

  return isJsonString(requestId) ? requestId : "";
}

export function writeLocalAgentDaemonLog(
  paths: LocalAgentDaemonPaths,
  level: "info" | "warn" | "error",
  event: string,
  fields: JsonObject,
): void {
  try {
    ensureLocalAgentDaemonStateDir(paths.stateDir);
    appendFileSync(paths.logPath, `${JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })}\n`, { mode: 0o600 });
    chmodSync(paths.logPath, 0o600);
  } catch {
    // Diagnostics must never break agent execution or shutdown.
  }
}

export function readLocalAgentDaemonLogs(paths: LocalAgentDaemonPaths, lines = 200): string {
  try {
    const content = readFileSync(paths.logPath, "utf8");

    return content.split(/\r?\n/).filter(Boolean).slice(-Math.max(1, lines)).join("\n");
  } catch {
    return "";
  }
}

function errorMessage(error: WireInput): string {
  return error instanceof Error ? error.message : String(error);
}

function daemonErrorPayload(error: WireInput): LocalAgentDaemonErrorPayload {
  if (error instanceof WorkflowError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }

  if (isLocalAgentError(error)) return toAgentErrorPayload(error);

  if (error instanceof LocalAgentDaemonProtocolError) {
    if (error.code === "PROTOCOL_MISMATCH") {
      return toAgentErrorPayload(new AgentDaemonProtocolMismatchError({
        code: "DAEMON_PROTOCOL_MISMATCH",
        operation: "request",
        retryable: false,
        cause: error,
        message: error.message,
      }));
    }

    if (error.code === "UNAUTHORIZED") {
      return toAgentErrorPayload(new AgentDaemonUnauthorizedError({
        code: "DAEMON_UNAUTHORIZED",
        operation: "request",
        retryable: false,
        cause: error,
        message: error.message,
      }));
    }

    return toAgentErrorPayload(new AgentDaemonInvalidRequestError({
      code: "DAEMON_INVALID_REQUEST",
      operation: "request",
      retryable: false,
      cause: error,
      message: error.message,
    }));
  }

  return toAgentErrorPayload(new AgentDaemonInternalError({
    code: "DAEMON_INTERNAL_ERROR",
    operation: "request",
    retryable: false,
    cause: error,
    message: "Local agent daemon encountered an unexpected internal failure.",
  }));
}

function unwrapManagerResult<T, E>(result: Result<T, E>): T {
  if (result.isErr()) throw result.error;

  return result.value;
}
