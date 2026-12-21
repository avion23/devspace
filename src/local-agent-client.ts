import { unsafeNarrow } from "./unsafe-narrow.js";
import { isJsonObject, isJsonString, optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { matchError, Result, type Result as BetterResult } from "better-result";
import { truncateChars } from "./core/output-budget.js";
import { redactSecrets } from "./local-agent-events.js";
import type { AgentConfig } from "./config.js";
import { childProcessEnvironment } from "./child-environment.js";
import {
  AgentDaemonConfigChangedError,
  AgentDaemonInvalidResponseError,
  AgentDaemonProtocolMismatchError,
  AgentDaemonStartupError,
  AgentDaemonTimeoutError,
  AgentDaemonUnavailableError,
  AgentProviderUnavailableError,
  agentErrorFromPayload,
  isAgentDaemonError,
  isProgrammerDefect,
  type AgentDaemonError,
  type LocalAgentError,
} from "./local-agent-errors.js";
import {
  decodeAgentRecord,
  decodeAgentRecordList,
  decodeAgentWaitResults,
  decodeDaemonHello,
  decodeDaemonLogs,
  decodeDaemonStatus,
  decodeTurnEvents,
  decodeLocalAgentDaemonResponse,
  decodeWorkflowCall,
  decodeWorkflowCallList,
  decodeWorkflowEventList,
  decodeWorkflowRun,
  decodeWorkflowRunList,
  encodeLocalAgentDaemonRequest,
  LocalAgentDaemonProtocolError,
  type LocalAgentDaemonErrorPayload,
  type LocalAgentDaemonRequest,
  type LocalAgentDaemonResponse,
  type LocalAgentDaemonStatus,
} from "./local-agent-daemon-protocol.js";
import { localAgentProviderConfigRevision } from "./local-agent-config.js";
import {
  LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
  ensureLocalAgentDaemonSecret,
  isProcessAlive,
  localAgentDaemonPaths,
  readLocalAgentDaemonSecret,
  type LocalAgentDaemonPaths,
} from "./local-agent-daemon-lifecycle.js";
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
import { devspaceConfigDir } from "./user-config.js";
import {
  WorkflowError,
  type WorkflowCall,
  type WorkflowEvent,
  type WorkflowRun,
  type WorkflowRunInput,
} from "./workflow-types.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 8_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 40;

type RequestError<M extends LocalAgentDaemonRequest["method"]> =
  M extends "agent.start" ? AgentStartError | AgentDaemonError
    : M extends "agent.continue" ? AgentContinueError | AgentDaemonError
      : M extends "agent.get" ? AgentLookupError | AgentDaemonError
        : M extends "agent.list" ? AgentListError | AgentDaemonError
          : M extends "agent.wait" ? AgentWaitError | AgentDaemonError
          : M extends "agent.events" ? AgentEventsError | AgentDaemonError
            : M extends `workflow.${string}` ? WorkflowError | AgentDaemonError
              : AgentDaemonError;

export interface LocalAgentClientOptions {
  stateDir: string;
  configRevision: string;
  configDir?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Starts the daemon detached; `onSpawnError` reports a spawn that fails after this call has returned. */
  spawnDaemon?: (onSpawnError: (cause: Error) => void) => void;
  endpoint?: string;
}

export class LocalAgentClient {
  private readonly stateDir: string;
  private readonly paths: LocalAgentDaemonPaths;
  private readonly configRevision: string;
  private readonly endpoint: string;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly spawnDaemon: (onSpawnError: (cause: Error) => void) => void;
  private startupPromise?: Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>>;

  constructor(options: LocalAgentClientOptions) {
    this.stateDir = options.stateDir;
    this.configRevision = options.configRevision;
    this.paths = localAgentDaemonPaths(options.stateDir);
    this.endpoint = options.endpoint ?? this.paths.endpoint;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.spawnDaemon = options.spawnDaemon ?? ((onSpawnError) => spawnLocalAgentDaemon(
      options.configDir ?? devspaceConfigDir(),
      process.env,
      onSpawnError,
    ));
  }

  async run(
    input: StartLocalAgentInput,
  ): Promise<BetterResult<LocalAgentRecord, AgentStartError | AgentDaemonError>> {
    return this.start(input);
  }

  async start(
    input: StartLocalAgentInput,
  ): Promise<BetterResult<LocalAgentRecord, AgentStartError | AgentDaemonError>> {
    const result = await this.request("agent.start", input);

    return decodeRequestResult(result, "agent.start", decodeAgentRecord);
  }

  async continue(
    agentId: string,
    prompt: string,
    overrides: RunOverrides = {},
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentContinueError | AgentDaemonError>> {
    const result = await this.request("agent.continue", {
      id: agentId,
      prompt,
      scope,
      ...optionalFields(Object.keys(overrides).length > 0 ? { overrides } : undefined),
    });

    return decodeRequestResult(result, "agent.continue", decodeAgentRecord);
  }

  async get(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentLookupError | AgentDaemonError>> {
    const result = await this.request("agent.get", { id: agentId, scope });

    return decodeRequestResult(result, "agent.get", decodeAgentRecord);
  }

  async list(
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord[], AgentListError | AgentDaemonError>> {
    const result = await this.request("agent.list", scope);

    return decodeRequestResult(result, "agent.list", decodeAgentRecordList);
  }

  async wait(
    agentIds: readonly string[],
    scope: LocalAgentWorkspaceScope,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<BetterResult<LocalAgentWaitResult[], AgentWaitError | AgentDaemonError>> {
    const transportTimeoutMs = timeoutMs === undefined
      ? null
      : Math.min(2_147_483_647, timeoutMs + this.requestTimeoutMs);

    const result = await this.request("agent.wait", {
      ids: [...agentIds],
      scope,
      ...optionalFields(timeoutMs === undefined ? undefined : { timeoutMs }),
    }, transportTimeoutMs, signal);

    return decodeRequestResult(result, "agent.wait", decodeAgentWaitResults);
  }

  async stopAgent(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentStopError | AgentDaemonError>> {
    const result = await this.request("agent.stop", { id: agentId, scope });

    return decodeRequestResult(result, "agent.stop", decodeAgentRecord);
  }

  async events(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
    query: LocalAgentTurnEventsQuery = {},
  ): Promise<BetterResult<LocalAgentTurnEvents, AgentEventsError | AgentDaemonError>> {
    const result = await this.request("agent.events", { id: agentId, scope, ...query });

    return decodeRequestResult(result, "agent.events", decodeTurnEvents);
  }

  async runWorkflow(
    input: WorkflowRunInput,
  ): Promise<BetterResult<WorkflowRun, WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.run", input);

    return decodeRequestResult(result, "workflow.run", decodeWorkflowRun);
  }

  async getWorkflow(
    id: string,
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<WorkflowRun, WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.get", { id, scope });

    return decodeRequestResult(result, "workflow.get", decodeWorkflowRun);
  }

  async listWorkflows(
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<WorkflowRun[], WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.list", scope);

    return decodeRequestResult(result, "workflow.list", decodeWorkflowRunList);
  }

  async waitWorkflow(
    id: string,
    scope: LocalAgentWorkspaceScope,
    timeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<BetterResult<WorkflowRun, WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.wait", { id, scope, timeoutMs }, timeoutMs + this.requestTimeoutMs, signal);

    return decodeRequestResult(result, "workflow.wait", decodeWorkflowRun);
  }

  async workflowCalls(
    id: string,
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<WorkflowCall[], WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.calls", { id, scope });

    return decodeRequestResult(result, "workflow.calls", decodeWorkflowCallList);
  }

  async workflowCall(
    id: string,
    index: number,
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<WorkflowCall, WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.call", { id, index, scope });

    return decodeRequestResult(result, "workflow.call", decodeWorkflowCall);
  }

  async workflowEvents(
    id: string,
    scope: LocalAgentWorkspaceScope,
    after = 0,
  ): Promise<BetterResult<WorkflowEvent[], WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.events", { id, scope, after });

    return decodeRequestResult(result, "workflow.events", decodeWorkflowEventList);
  }

  async cancelWorkflow(
    id: string,
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<WorkflowRun, WorkflowError | AgentDaemonError>> {
    const result = await this.request("workflow.cancel", { id, scope });

    return decodeRequestResult(result, "workflow.cancel", decodeWorkflowRun);
  }

  async status(): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const result = await this.requestExisting("daemon.status", {});

    return decodeRequestResult(result, "daemon.status", decodeDaemonStatus);
  }

  /** Refuses with DAEMON_BUSY while turns or workflows run, unless `force`. */
  async stop(force = false): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const result = await this.requestExisting("daemon.stop", force ? {} : { ifIdle: true });

    return decodeRequestResult(result, "daemon.stop", decodeDaemonStatus);
  }

  async logs(lines = 200): Promise<BetterResult<string, AgentDaemonError>> {
    const result = await this.requestExisting("daemon.logs", { lines });

    return decodeRequestResult(result, "daemon.logs", decodeDaemonLogs);
  }

  async ensureReady(): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    if (this.startupPromise) return this.startupPromise;
    this.startupPromise = this.ensureReadyInternal().finally(() => {
      this.startupPromise = undefined;
    });

    return this.startupPromise;
  }

  private async ensureReadyForObservation(): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const existing = await this.tryHello(true);

    if (existing.isErr()) return existing;

    if (existing.value) return Result.ok(existing.value);

    return this.ensureReady();
  }

  private async ensureReadyInternal(): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const existing = await this.tryHello();

    if (existing.isErr()) return existing;

    if (existing.value) return Result.ok(existing.value);

    const startupFailure = (cause: WireInput) => {
      const rawDetail = cause instanceof Error
        ? cause.message
        : isJsonObject(cause) && isJsonString(cause.message)
          ? cause.message
          : "";

      const redacted = redactSecrets(rawDetail.replace(/\s+/g, " ").trim());
      const detail = redacted.length > 240 ? `${truncateChars(redacted, 237)}...` : redacted;

      return Result.err(new AgentDaemonStartupError({
        code: "DAEMON_STARTUP_FAILURE",
        operation: "startup",
        retryable: true,
        cause,
        message: detail
          ? `Unable to start the local agent daemon in ${this.stateDir}: ${detail}`
          : `Unable to start the local agent daemon in ${this.stateDir}.`,
      }));
    };

    let spawnError: Error | undefined;

    try {
      this.spawnDaemon((cause) => {
        spawnError = cause;
      });
    } catch (cause) {
      return startupFailure(cause);
    }

    // Elapsed time is measured on the monotonic clock: a wall-clock step must not cut or stretch the wait.
    const deadline = performance.now() + this.startupTimeoutMs;
    let lastError: AgentDaemonError | undefined;

    while (performance.now() < deadline) {
      await delay(RETRY_DELAY_MS);
      const ready = await this.tryHello();

      // Our daemon never spawned and no other one answers: report the cause now instead of at the deadline.
      if (spawnError && !(ready.isOk() && ready.value)) return startupFailure(spawnError);

      if (ready.isErr()) {
        lastError = ready.error;

        if (
          ready.error.code === "DAEMON_PROTOCOL_MISMATCH"
          || ready.error.code === "DAEMON_INVALID_RESPONSE"
        ) return ready;
        continue;
      }

      if (ready.value) return Result.ok(ready.value);
    }

    return startupFailure(lastError);
  }

  private async tryHello(
    allowStaleBusyConfig = false,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const authToken = this.authTokenResult("hello");

    if (authToken.isErr()) return authToken;

    const response = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      authToken: authToken.value,
      method: "hello",
      params: {},
      configRevision: this.configRevision,
    }, this.requestTimeoutMs);

    if (response.isErr()) {
      if (
        response.error.code === "DAEMON_UNAVAILABLE"
        || response.error.code === "DAEMON_TIMEOUT"
      ) return Result.ok(undefined);

      return response;
    }

    if (!response.value.ok) {
      const error = decodeRemoteError(response.value.error, "hello");

      if (!isAgentDaemonError(error)) {
        return Result.err(new AgentDaemonInvalidResponseError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: "hello",
          retryable: false,
          cause: response.value.error,
          message: "Local agent daemon returned an invalid hello error.",
        }));
      }

      if (
        error.code === "DAEMON_PROTOCOL_MISMATCH"
        && response.value.protocolVersion < LOCAL_AGENT_DAEMON_PROTOCOL_VERSION
      ) {
        return this.replaceIdleOlderDaemon(authToken.value, response.value.protocolVersion, error);
      }

      return error.code === "DAEMON_UNAVAILABLE" ? Result.ok(undefined) : Result.err(error);
    }

    const decoded = decodeValue(response.value.result, "hello", decodeDaemonHello);

    if (decoded.isErr()) return decoded;

    if (!decoded.value.configMatches) {
      if (allowStaleBusyConfig && daemonBusy(decoded.value.status)) {
        return Result.ok(decoded.value.status);
      }

      return this.replaceIdleChangedDaemon(authToken.value, decoded.value.status);
    }

    return Result.ok(decoded.value.status.state === "ready" ? decoded.value.status : undefined);
  }

  private async replaceIdleChangedDaemon(
    authToken: string,
    status: LocalAgentDaemonStatus,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const changed = new AgentDaemonConfigChangedError({
      code: "DAEMON_CONFIG_CHANGED",
      operation: "startup",
      retryable: true,
      message: daemonBusy(status)
        ? "The local agent daemon is running active turns with an older provider configuration. Retry after they finish."
        : "The local agent daemon is using an older provider configuration.",
    });

    if (daemonBusy(status)) return Result.err(changed);

    return this.stopIdleDaemon(authToken, LOCAL_AGENT_DAEMON_PROTOCOL_VERSION, status, changed);
  }

  private async replaceIdleOlderDaemon(
    authToken: string,
    protocolVersion: number,
    mismatch: AgentDaemonProtocolMismatchError,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const statusResponse = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion,
      authToken,
      method: "hello",
      params: {},
      configRevision: this.configRevision,
    }, this.requestTimeoutMs);

    if (statusResponse.isErr() || !statusResponse.value.ok) return Result.err(mismatch);
    const status = decodeValue(statusResponse.value.result, "hello", decodeDaemonStatus);

    if (status.isErr()) return status;

    if (daemonBusy(status.value)) {
      return Result.err(new AgentDaemonProtocolMismatchError({
        code: "DAEMON_PROTOCOL_MISMATCH",
        operation: "startup",
        retryable: true,
        cause: mismatch,
        message: "An older local agent daemon is still running active turns. Retry after they finish.",
      }));
    }

    return this.stopIdleDaemon(authToken, protocolVersion, status.value, mismatch);
  }

  private async stopIdleDaemon(
    authToken: string,
    protocolVersion: number,
    status: LocalAgentDaemonStatus,
    cause: AgentDaemonProtocolMismatchError | AgentDaemonConfigChangedError,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const stopResponse = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion,
      authToken,
      method: "daemon.stop",
      // Older daemons do not support atomic idle replacement. Their existing
      // best-effort upgrade path remains available through the legacy shape.
      params: protocolVersion === LOCAL_AGENT_DAEMON_PROTOCOL_VERSION
        ? { ifIdle: true }
        : {},
    }, this.requestTimeoutMs);

    if (stopResponse.isErr() || !stopResponse.value.ok) return Result.err(cause);

    const deadline = performance.now() + this.startupTimeoutMs;

    while (performance.now() < deadline) {
      await delay(RETRY_DELAY_MS);

      const probe = await sendRequest(this.endpoint, {
        requestId: randomUUID(),
        protocolVersion,
        authToken,
        method: "hello",
        params: {},
        configRevision: this.configRevision,
      }, Math.min(this.requestTimeoutMs, 250));

      if (probe.isErr() && probe.error.code === "DAEMON_UNAVAILABLE") {
        if (!existsSync(this.paths.lockPath) || !isProcessAlive(status.pid)) {
          return Result.ok(undefined);
        }

        continue;
      }

      if (probe.isOk() && probe.value.protocolVersion > protocolVersion) {
        // Another client completed the replacement while this client was
        // waiting for the old endpoint to disappear.
        return this.tryHello();
      }

      if (probe.isOk() && probe.value.ok && protocolVersion === LOCAL_AGENT_DAEMON_PROTOCOL_VERSION) {
        const hello = decodeValue(probe.value.result, "hello", decodeDaemonHello);

        if (hello.isErr()) return hello;

        if (hello.value.configMatches && hello.value.status.state === "ready") {
          return Result.ok(hello.value.status);
        }
      }
    }

    return Result.err(new AgentDaemonStartupError({
      code: "DAEMON_STARTUP_FAILURE",
      operation: "startup",
      retryable: true,
      cause,
      message: "The local agent daemon did not stop in time for replacement.",
    }));
  }

  private async request<M extends LocalAgentDaemonRequest["method"]>(
    method: M,
    params: Extract<LocalAgentDaemonRequest, { method: M }>['params'],
    timeoutMs: number | null = this.requestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<BetterResult<WireInput, RequestError<M>>> {
    const ready = await (isObservationRequest(method)
      ? this.ensureReadyForObservation()
      : this.ensureReady());

    // SAFETY: The surrounding checks or construction already match this type.
    if (ready.isErr()) return unsafeNarrow<BetterResult<WireInput, RequestError<M>>>(ready);
    const authToken = this.authTokenResult(method);

    // SAFETY: The surrounding checks or construction already match this type.
    if (authToken.isErr()) return unsafeNarrow<BetterResult<WireInput, RequestError<M>>>(authToken);

    // SAFETY: The surrounding checks or construction already match this type.
    const response = await sendRequest(this.endpoint, unsafeNarrow<LocalAgentDaemonRequest>({
      requestId: randomUUID(),
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      authToken: authToken.value,
      method,
      params,
    }), timeoutMs ?? undefined, signal);

    if (response.isErr()) return unsafeNarrow<BetterResult<WireInput, RequestError<M>>>(response);

    if (!response.value.ok) {
      const error = isWorkflowMethod(method)
        ? decodeWorkflowRemoteError(response.value.error)
        : decodeRemoteError(response.value.error, method);

      if (!isRequestError(method, error)) {
        // SAFETY: The surrounding checks or construction already match this type.
        return Result.err(new AgentDaemonInvalidResponseError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: method,
          retryable: false,
          cause: response.value.error,
          message: "Local agent daemon returned an error that is invalid for this request.",
        })) as BetterResult<unknown, RequestError<M>>;
      }

      // SAFETY: The surrounding checks or construction already match this type.
      return Result.err(error) as BetterResult<unknown, RequestError<M>>;
    }

    return Result.ok(response.value.result);
  }

  private async requestExisting<M extends LocalAgentDaemonRequest["method"]>(
    method: M,
    params: Extract<LocalAgentDaemonRequest, { method: M }>['params'],
  ): Promise<BetterResult<unknown, AgentDaemonError>> {
    const authToken = this.existingAuthTokenResult(method);

    if (authToken.isErr()) return authToken;

    if (!authToken.value) {
      return Result.err(new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation: method,
        retryable: true,
        message: "Local agent daemon is not running.",
      }));
    }

    // SAFETY: The surrounding checks or construction already match this type.
    const response = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      authToken: authToken.value,
      method,
      params,
    } as LocalAgentDaemonRequest, this.requestTimeoutMs);

    if (response.isErr()) return response;

    if (!response.value.ok) {
      const error = decodeRemoteError(response.value.error, method);

      if (isAgentDaemonError(error)) return Result.err(error);

      return Result.err(new AgentDaemonInvalidResponseError({
        code: "DAEMON_INVALID_RESPONSE",
        operation: method,
        retryable: false,
        cause: response.value.error,
        message: "Local agent daemon returned an invalid daemon-control error.",
      }));
    }

    return Result.ok(response.value.result);
  }

  private authTokenResult(
    operation: string,
  ): BetterResult<string, AgentDaemonUnavailableError> {
    try {
      return Result.ok(ensureLocalAgentDaemonSecret(this.paths));
    } catch (cause) {
      if (isProgrammerDefect(cause)) throw cause;

      return Result.err(new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation,
        retryable: false,
        cause,
        message: "Local agent daemon credentials are unavailable.",
      }));
    }
  }

  private existingAuthTokenResult(
    operation: string,
  ): BetterResult<string | undefined, AgentDaemonUnavailableError> {
    try {
      return Result.ok(readLocalAgentDaemonSecret(this.paths));
    } catch (cause) {
      if (isProgrammerDefect(cause)) throw cause;

      return Result.err(new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation,
        retryable: false,
        cause,
        message: "Local agent daemon credentials are unavailable.",
      }));
    }
  }
}

function isObservationRequest(
  method: LocalAgentDaemonRequest["method"],
): boolean {
  return method === "agent.get" || method === "agent.list" || method === "agent.wait" || method === "agent.events"
    || method === "workflow.get" || method === "workflow.list" || method === "workflow.wait"
    || method === "workflow.calls" || method === "workflow.call" || method === "workflow.events"
    || method === "workflow.cancel";
}

export function createLocalAgentClient(
  config: Pick<AgentConfig, "configDir" | "stateDir" | "subagents">,
): LocalAgentClient {
  return new LocalAgentClient({
    configDir: config.configDir,
    stateDir: config.stateDir,
    configRevision: localAgentProviderConfigRevision(config.subagents),
  });
}

export function resolveDaemonNodeExecutable(
  execPath = process.execPath,
  pathExists: (p: string) => boolean = existsSync,
): string {
  return pathExists(execPath) ? execPath : "node";
}

/**
 * Spawns the daemon detached. A spawn can fail after this returns (the executable vanished, the
 * process table is full); that arrives as an `error` event, which would crash the server if
 * nothing listened, so it is always handed to `onSpawnError`.
 */
export function spawnLocalAgentDaemon(
  configDir: string,
  env: NodeJS.ProcessEnv,
  onSpawnError: (cause: Error) => void,
): void {
  const entrypoint = resolveDaemonEntrypoint();

  const silenceSqliteWarning = new URL("../bin/silence-sqlite-warning.js", import.meta.url).href;

  const child = spawn(resolveDaemonNodeExecutable(), [
    ...daemonExecArgv(process.execArgv),
    "--import",
    silenceSqliteWarning,
    entrypoint,
  ], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: localAgentDaemonEnvironment(configDir, env),
  });

  child.once("error", onSpawnError);
  child.unref();
}

export function localAgentDaemonEnvironment(
  configDir: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return childProcessEnvironment({ ...env, DEVSPACE_CONFIG_DIR: configDir });
}

export function daemonExecArgv(execArgv: readonly string[]): string[] {
  const result: string[] = [];

  for (let index = 0; index < execArgv.length; index += 1) {
    const argument = execArgv[index]!;

    if (/^--inspect(?:-brk|-wait)?(?:=.*)?$/.test(argument)) continue;

    if (argument === "--inspect-port") {
      index += 1;
      continue;
    }

    if (argument.startsWith("--inspect-port=")) continue;
    result.push(argument);
  }

  return result;
}

export function resolveDaemonEntrypoint(): string {
  const compiled = fileURLToPath(new URL("./local-agent-daemon-main.js", import.meta.url));

  if (existsSync(compiled)) return compiled;

  return fileURLToPath(new URL("./local-agent-daemon-main.ts", import.meta.url));
}

/**
 * Sends one request over its own connection. When `signal` aborts, the connection is destroyed
 * and the call resolves with a retryable error; the daemon sees the close and releases whatever
 * the request was waiting on. This needs no protocol message, so it is wire-compatible.
 */
async function sendRequest(
  endpoint: string,
  request: LocalAgentDaemonRequest,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<BetterResult<LocalAgentDaemonResponse, AgentDaemonError>> {
  const abortedResult = () => Result.err(new AgentDaemonUnavailableError({
    code: "DAEMON_UNAVAILABLE",
    operation: request.method,
    retryable: true,
    message: "The local agent daemon request was aborted by its caller.",
  }));

  if (signal?.aborted) return abortedResult();

  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    let buffer = "";
    let settled = false;

    const timer = timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          finish(Result.err(new AgentDaemonTimeoutError({
            code: "DAEMON_TIMEOUT",
            operation: request.method,
            retryable: true,
            message: "Timed out waiting for the local agent daemon.",
          })), true);
        }, timeoutMs);

    const finish = (
      result: BetterResult<LocalAgentDaemonResponse, AgentDaemonError>,
      destroy = false,
    ) => {
      if (settled) return;
      settled = true;

      if (timer) clearTimeout(timer);

      signal?.removeEventListener("abort", onAbort);

      if (destroy) socket.destroy();
      resolve(result);
    };

    const onAbort = () => finish(abortedResult(), true);

    signal?.addEventListener("abort", onAbort, { once: true });

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string | Buffer) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");

      if (newline === -1) return;

      try {
        // SAFETY: The surrounding checks or construction already match this type.
        const response = decodeLocalAgentDaemonResponse(JSON.parse(buffer.slice(0, newline)) as unknown);

        if (response.requestId !== request.requestId) {
          throw new LocalAgentDaemonProtocolError("INVALID_RESPONSE", "Daemon response request id did not match.");
        }

        finish(Result.ok(response));
        socket.end();
      } catch (cause) {
        finish(Result.err(new AgentDaemonInvalidResponseError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: request.method,
          retryable: false,
          cause,
          message: "Local agent daemon returned an invalid response.",
        })), true);
      }
    });
    socket.once("error", (cause) => finish(Result.err(new AgentDaemonUnavailableError({
      code: "DAEMON_UNAVAILABLE",
      operation: request.method,
      retryable: true,
      cause,
      message: "Local agent daemon is unavailable.",
    }))));
    socket.once("close", () => {
      if (!settled) {
        finish(Result.err(new AgentDaemonUnavailableError({
          code: "DAEMON_UNAVAILABLE",
          operation: request.method,
          retryable: true,
          message: "Local agent daemon closed the connection.",
        })));
      }
    });
    socket.once("connect", () => socket.write(encodeLocalAgentDaemonRequest(request)));
  });
}

function decodeRequestResult<T, E>(
  result: BetterResult<WireInput, E>,
  operation: string,
  decode: (value: WireInput) => T,
): BetterResult<T, E | AgentDaemonInvalidResponseError> {
  return result.andThen((value) => decodeValue(value, operation, decode));
}

function decodeValue<T>(
  value: WireInput,
  operation: string,
  decode: (value: WireInput) => T,
): BetterResult<T, AgentDaemonInvalidResponseError> {
  try {
    return Result.ok(decode(value));
  } catch (cause) {
    return Result.err(new AgentDaemonInvalidResponseError({
      code: "DAEMON_INVALID_RESPONSE",
      operation,
      retryable: false,
      cause,
      message: "Local agent daemon returned an invalid response.",
    }));
  }
}

function decodeRemoteError(
  payload: LocalAgentDaemonErrorPayload,
  operation: string,
): LocalAgentError {
  const decoded = agentErrorFromPayload(payload);

  return decoded ?? new AgentDaemonInvalidResponseError({
    code: "DAEMON_INVALID_RESPONSE",
    operation,
    retryable: false,
    cause: payload,
    message: "Local agent daemon returned an unknown error code.",
  });
}

function decodeWorkflowRemoteError(payload: LocalAgentDaemonErrorPayload): LocalAgentError | WorkflowError {
  const decoded = agentErrorFromPayload(payload);

  return decoded && isAgentDaemonError(decoded)
    ? decoded
    : new WorkflowError(payload.code, payload.message, payload.retryable ?? false);
}

type WorkflowDaemonMethod = Extract<LocalAgentDaemonRequest["method"], `workflow.${string}`>;

function isWorkflowMethod(method: LocalAgentDaemonRequest["method"]): method is WorkflowDaemonMethod {
  return method.startsWith("workflow.");
}

function isRequestError(
  method: LocalAgentDaemonRequest["method"],
  error: LocalAgentError | WorkflowError,
): boolean {
  if (error instanceof WorkflowError) return method.startsWith("workflow.");

  const category = matchError(error, {
    AgentTargetError: () => "target" as const,
    AgentConflictError: () => "conflict" as const,
    AgentScopeError: () => "scope" as const,
    AgentProviderUnavailableError: () => "provider" as const,
    AgentProviderCancelledError: () => "provider" as const,
    AgentProviderProtocolError: () => "provider" as const,
    AgentProviderExecutionError: () => "provider" as const,
    AgentSandboxUnavailableError: () => "provider" as const,
    AgentDaemonUnavailableError: () => "daemon" as const,
    AgentDaemonBusyError: () => "daemon" as const,
    AgentDaemonStartupError: () => "daemon" as const,
    AgentDaemonTimeoutError: () => "daemon" as const,
    AgentDaemonProtocolMismatchError: () => "daemon" as const,
    AgentDaemonConfigChangedError: () => "daemon" as const,
    AgentDaemonUnauthorizedError: () => "daemon" as const,
    AgentDaemonInvalidRequestError: () => "daemon" as const,
    AgentDaemonInvalidResponseError: () => "daemon" as const,
    AgentDaemonInternalError: () => "daemon" as const,
    AgentStoreError: () => "store" as const,
  });

  if (category === "daemon") return true;

  switch (method) {
    case "agent.start":
    case "agent.continue":
      return category === "target"
        || category === "scope"
        || category === "conflict"
        || category === "store"
        || error instanceof AgentProviderUnavailableError;
    case "agent.get":
    case "agent.wait":
    case "agent.events":
      return category === "target" || category === "scope" || category === "store";
    case "agent.stop":
      return category === "target"
        || category === "scope"
        || category === "conflict"
        || category === "store";
    case "agent.list":
      return category === "scope" || category === "store";
    case "workflow.run":
    case "workflow.get":
    case "workflow.list":
    case "workflow.wait":
    case "workflow.calls":
    case "workflow.call":
    case "workflow.events":
    case "workflow.cancel":
      return false;
    case "hello":
    case "daemon.status":
    case "daemon.stop":
    case "daemon.logs":
      return false;
  }
}

function daemonBusy(status: LocalAgentDaemonStatus): boolean {
  return status.activeTurns > 0 || (status.activeWorkflows ?? 0) > 0;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
