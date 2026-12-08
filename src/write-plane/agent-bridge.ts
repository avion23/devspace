import type { AgentConfig, ServerConfig } from "../config.js";
import { optionalFields } from "../json-value.js";
import type { JsonValue, WireInput } from "../json-value.js";
import { getLocalAgentProviderAvailabilitySnapshot } from "../local-agent-availability.js";
import {
  buildLocalAgentCatalog,
  buildLocalAgentProviderStatuses,
  type LocalAgentProviderStatus,
} from "../local-agent-catalog.js";
import { createLocalAgentClient, type LocalAgentClient } from "../local-agent-client.js";
import { validateAgentId } from "../local-agent-id.js";
import type { LocalAgentTurnEvents, LocalAgentTurnEventsQuery, LocalAgentWaitResult } from "../local-agent-manager.js";
import type { LocalAgentDriverKind } from "../local-agent-provider.js";
import type { LocalAgentWriteMode } from "../local-agent-runtime.js";
import {
  sandboxExposure,
  type LocalAgentRecord,
  type LocalAgentStatus,
  type LocalAgentWorkspaceScope,
} from "../local-agent-store.js";
import {
  WorkflowError,
  workflowFailure,
  type WorkflowFailure,
  type WorkflowRun,
  type WorkflowStatus,
  type WorkflowWriteMode,
} from "../workflow-types.js";
import type { Workspace } from "../workspaces.js";
import type { Result as BetterResult } from "better-result";

const AGENT_HANDLE_PREFIX = "agent:";

const RESERVED_REQUEST_ID_PREFIXES = ["exec_", "proc_", "wfl_", "agent:"] as const;

/** Structural client interface matching the subagent and workflow operations of `LocalAgentClient`. */
export interface AgentClientLike extends Pick<
  LocalAgentClient,
  | "start"
  | "continue"
  | "get"
  | "list"
  | "wait"
  | "stopAgent"
  | "events"
  | "runWorkflow"
  | "getWorkflow"
  | "listWorkflows"
  | "waitWorkflow"
  | "cancelWorkflow"
> {}

/** Configuration and optional dependency overrides for `AgentBridge`. */
export interface AgentBridgeOptions {
  config: ServerConfig;
  clientFactory?: () => AgentClientLike;
  resolveProviders?: () => LocalAgentProviderStatus[];
}

/** Error payload contract accepted by `unwrapAgentResult`. */
export interface AgentBridgeErrorLike {
  message: string;
  code?: string;
  retryable?: boolean;
}

/** Error thrown when an underlying `LocalAgentClient` call returns a failure `Result`. */
export class AgentBridgeError extends Error {
  readonly code?: string;
  readonly retryable?: boolean;

  constructor(error: AgentBridgeErrorLike) {
    super(error.message, { cause: error });
    this.name = "AgentBridgeError";
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

/** One usable profile or provider entry returned by `AgentBridge.targets`. */
export interface AgentTargetSnapshotEntry {
  name: string;
  kind: "profile" | "provider";
  provider: string;
  model?: string;
  effort?: string;
  description?: string;
  note?: string;
}

/** One enabled provider that failed preflight or is unusable under current settings. */
export interface UnavailableAgentTarget {
  id: string;
  reason: string;
}

/** Available and unavailable subagent targets for a workspace. */
export interface AgentTargetsSnapshot {
  enabled: boolean;
  targets: AgentTargetSnapshotEntry[];
  unavailable: UnavailableAgentTarget[];
}

/** Input payload for launching a new subagent run via `AgentBridge.run`. */
export interface AgentRunBridgeInput {
  target: string;
  prompt: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  requestId?: string;
  worktree?: boolean | { branch?: string };
}

/** Input payload for continuing an existing subagent via `AgentBridge.continue`. */
export interface AgentContinueBridgeInput {
  agentId: string;
  prompt: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
}

/** Input payload for starting or resuming a workflow run via `AgentBridge.runWorkflow`. */
export interface WorkflowRunBridgeInput {
  source?: string;
  name?: string;
  args?: JsonValue;
  resume?: string;
  writeMode?: WorkflowWriteMode;
}

/** Normalized snapshot of a `LocalAgentRecord` suitable for downstream projection. */
export interface NormalizedAgentRecord {
  id: string;
  workspaceId?: string;
  workspaceRoot: string;
  worktreePath?: string;
  branch?: string;
  profile: string;
  provider: string;
  driver: LocalAgentDriverKind;
  model?: string;
  effort?: string;
  writeMode: LocalAgentWriteMode;
  status: LocalAgentStatus;
  latestTurnId?: string;
  latestResponse?: string;
  error?: string;
  errorCode?: string;
  errorRetryable?: boolean;
  errorDetail?: string;
  sandbox?: "full-access" | "worktree-embedded";
  warnings?: string[];
  previouslyUnsandboxed?: true;
  lastUnsandboxedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Normalized snapshot of a `WorkflowRun` suitable for downstream projection. */
export interface NormalizedWorkflowRun {
  id: string;
  name: string;
  workspaceId?: string;
  workspaceRoot: string;
  status: WorkflowStatus;
  writeMode: WorkflowWriteMode;
  concurrency: number;
  callCount: number;
  resumeOf?: string;
  result?: JsonValue;
  error?: WorkflowFailure;
  createdAt: string;
  updatedAt: string;
}

/** Extracts the minimal `AgentConfig` slice from a `ServerConfig`. */
export function toAgentConfig(config: ServerConfig): AgentConfig {
  return {
    configDir: config.configDir,
    allowedRoots: config.allowedRoots,
    stateDir: config.stateDir,
    worktreeRoot: config.worktreeRoot,
    devspaceAgentsDir: config.devspaceAgentsDir,
    subagents: config.subagents,
    agentDir: config.agentDir,
  };
}

/** Unwraps a `better-result` `Result`, throwing an `Error` with preserved message/code on failure. */
export function unwrapAgentResult<T, E extends AgentBridgeErrorLike>(
  result: BetterResult<T, E>,
): T {
  if (result.isErr()) {
    throw new AgentBridgeError(result.error);
  }

  return result.value;
}

/** Converts an untyped daemon/workflow failure payload into a typed `WorkflowError`. */
export function workflowFailureToError(error: WireInput): WorkflowError {
  const failure = workflowFailure(error);

  return new WorkflowError(failure.code, failure.message, failure.retryable);
}

/** Normalizes a raw agent handle or ID, stripping a leading `agent:` prefix if present and validating syntax. */
export function normalizeAgentId(rawAgentId: string): string {
  const candidate = rawAgentId.startsWith(AGENT_HANDLE_PREFIX)
    ? rawAgentId.slice(AGENT_HANDLE_PREFIX.length)
    : rawAgentId;

  return validateAgentId(candidate);
}

/** Validates a caller-supplied `requestId`, rejecting reserved handle prefixes. */
export function validateAgentRequestId(requestId: string): string {
  const validated = validateAgentId(requestId, "Request id");

  for (const prefix of RESERVED_REQUEST_ID_PREFIXES) {
    if (validated.startsWith(prefix)) {
      throw new Error(`Request id '${validated}' cannot start with reserved prefix '${prefix}'.`);
    }
  }

  return validated;
}

/** Maps a `LocalAgentRecord` into a normalized read-only projection. */
export function normalizeAgentRecord(record: LocalAgentRecord): NormalizedAgentRecord {
  const exposure = sandboxExposure(record);

  return {
    id: record.id,
    ...optionalFields(record.workspaceId !== undefined ? { workspaceId: record.workspaceId } : undefined),
    workspaceRoot: record.workspaceRoot,
    ...optionalFields(record.worktreePath !== undefined ? { worktreePath: record.worktreePath } : undefined),
    ...optionalFields(record.branch !== undefined ? { branch: record.branch } : undefined),
    profile: record.profileName,
    provider: record.providerInstanceId,
    driver: record.driver,
    ...optionalFields(record.model !== undefined ? { model: record.model } : undefined),
    ...optionalFields(record.effort !== undefined ? { effort: record.effort } : undefined),
    writeMode: record.writeMode,
    status: record.status,
    ...optionalFields(record.latestTurnId !== undefined ? { latestTurnId: record.latestTurnId } : undefined),
    ...optionalFields(record.latestResponse !== undefined ? { latestResponse: record.latestResponse } : undefined),
    ...optionalFields(record.error !== undefined ? { error: record.error } : undefined),
    ...optionalFields(record.errorCode !== undefined ? { errorCode: record.errorCode } : undefined),
    ...optionalFields(record.errorRetryable !== undefined ? { errorRetryable: record.errorRetryable } : undefined),
    ...optionalFields(record.errorDetail !== undefined ? { errorDetail: record.errorDetail } : undefined),
    ...exposure,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** Maps a `WorkflowRun` into a normalized read-only projection. */
export function normalizeWorkflowRun(run: WorkflowRun): NormalizedWorkflowRun {
  return {
    id: run.id,
    name: run.name,
    ...optionalFields(run.workspaceId !== undefined ? { workspaceId: run.workspaceId } : undefined),
    workspaceRoot: run.workspaceRoot,
    status: run.status,
    writeMode: run.writeMode,
    concurrency: run.concurrency,
    callCount: run.callCount,
    ...optionalFields(run.resumeOf !== undefined ? { resumeOf: run.resumeOf } : undefined),
    ...optionalFields(run.result !== undefined ? { result: run.result } : undefined),
    ...optionalFields(run.error !== undefined ? { error: run.error } : undefined),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

/**
 * Workspace-scoped bridge over `LocalAgentClient` with lazy daemon client initialization.
 *
 * Construction and `targets()` never instantiate the daemon client; daemon-backed methods
 * enforce `config.subagents.enabled` and memoize a single client on first use.
 */
export class AgentBridge {
  private client?: AgentClientLike;

  constructor(private readonly options: AgentBridgeOptions) {}

  /** Returns whether subagents are enabled in the server configuration. */
  isEnabled(): boolean {
    return this.options.config.subagents.enabled;
  }

  /** Builds the workspace's target catalog without instantiating the daemon client. */
  targets(workspace: Workspace): AgentTargetsSnapshot {
    const providers = this.options.resolveProviders
      ? this.options.resolveProviders()
      : buildLocalAgentProviderStatuses(
        this.options.config.subagents,
        getLocalAgentProviderAvailabilitySnapshot(process.env, this.options.config.subagents),
      );

    const catalog = buildLocalAgentCatalog(
      this.options.config.subagents,
      workspace.agentProfiles,
      providers,
    );

    const targets: AgentTargetSnapshotEntry[] = [];
    const unavailable: UnavailableAgentTarget[] = [];

    for (const profile of catalog.profiles) {
      targets.push({
        name: profile.name,
        kind: "profile",
        provider: profile.provider,
        ...optionalFields(profile.model !== undefined ? { model: profile.model } : undefined),
        ...optionalFields(profile.effort !== undefined ? { effort: profile.effort } : undefined),
        description: profile.description,
      });
    }

    for (const provider of catalog.providers) {
      if (provider.usable) {
        targets.push({
          name: provider.id,
          kind: "provider",
          provider: provider.id,
          ...optionalFields(provider.model !== undefined ? { model: provider.model } : undefined),
          ...optionalFields(provider.effort !== undefined ? { effort: provider.effort } : undefined),
          ...optionalFields(provider.note !== undefined ? { note: provider.note } : undefined),
        });
        continue;
      }

      unavailable.push({
        id: provider.id,
        reason: provider.reason ?? (catalog.enabled ? "provider preflight failed" : "subagents disabled"),
      });
    }

    return {
      enabled: catalog.enabled,
      targets,
      unavailable,
    };
  }

  /** Lists subagents scoped to the given workspace. */
  async list(workspace: Workspace): Promise<LocalAgentRecord[]> {
    return unwrapAgentResult(await this.getClient().list(this.scope(workspace)));
  }

  /** Fetches the latest state for one subagent in the given workspace. */
  async show(workspace: Workspace, rawAgentId: string): Promise<LocalAgentRecord> {
    const client = this.getClient();
    const agentId = normalizeAgentId(rawAgentId);

    return unwrapAgentResult(await client.get(agentId, this.scope(workspace)));
  }

  /** Fetches persisted turn events for one subagent in the given workspace. */
  async events(
    workspace: Workspace,
    rawAgentId: string,
    query?: LocalAgentTurnEventsQuery,
  ): Promise<LocalAgentTurnEvents> {
    const client = this.getClient();
    const agentId = normalizeAgentId(rawAgentId);

    return unwrapAgentResult(await client.events(agentId, this.scope(workspace), query));
  }

  /** Waits for one or more subagents in the given workspace until completion, timeout, or abort. */
  async waitAgents(
    workspace: Workspace,
    rawAgentIds: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<LocalAgentWaitResult[]> {
    const client = this.getClient();
    const agentIds = rawAgentIds.map(normalizeAgentId);
    const scope = this.scope(workspace);

    return raceWithAbortSignal(
      async () => unwrapAgentResult(await client.wait(agentIds, scope, timeoutMs)),
      signal,
    );
  }

  /** Fetches one workflow run in the given workspace. */
  async getWorkflow(workspace: Workspace, workflowId: string): Promise<WorkflowRun> {
    return unwrapAgentResult(await this.getClient().getWorkflow(workflowId, this.scope(workspace)));
  }

  /** Lists workflow runs in the given workspace. */
  async listWorkflows(workspace: Workspace): Promise<WorkflowRun[]> {
    return unwrapAgentResult(await this.getClient().listWorkflows(this.scope(workspace)));
  }

  /** Waits for a workflow run in the given workspace until completion, timeout, or abort. */
  async waitWorkflow(
    workspace: Workspace,
    workflowId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowRun> {
    const client = this.getClient();
    const scope = this.scope(workspace);

    return raceWithAbortSignal(
      async () => unwrapAgentResult(await client.waitWorkflow(workflowId, scope, timeoutMs)),
      signal,
    );
  }

  /** Launches a new subagent run scoped to the given workspace. */
  async run(workspace: Workspace, input: AgentRunBridgeInput): Promise<LocalAgentRecord> {
    const client = this.getClient();
    const agentId = input.requestId !== undefined ? validateAgentRequestId(input.requestId) : undefined;
    const worktree = normalizeWorktreeOption(input.worktree);
    const scope = this.scope(workspace);

    return unwrapAgentResult(
      await client.start({
        ...optionalFields(agentId !== undefined ? { agentId } : undefined),
        target: input.target,
        prompt: input.prompt,
        workspaceRoot: scope.workspaceRoot,
        ...optionalFields(scope.workspaceId !== undefined ? { workspaceId: scope.workspaceId } : undefined),
        ...optionalFields(input.model !== undefined ? { model: input.model } : undefined),
        ...optionalFields(input.effort !== undefined ? { effort: input.effort } : undefined),
        ...optionalFields(input.writeMode !== undefined ? { writeMode: input.writeMode } : undefined),
        ...optionalFields(worktree !== undefined ? { worktree } : undefined),
      }),
    );
  }

  /** Continues an existing subagent in the given workspace with a follow-up prompt. */
  async continue(workspace: Workspace, input: AgentContinueBridgeInput): Promise<LocalAgentRecord> {
    const client = this.getClient();
    const agentId = normalizeAgentId(input.agentId);

    return unwrapAgentResult(
      await client.continue(
        agentId,
        input.prompt,
        {
          ...optionalFields(input.model !== undefined ? { model: input.model } : undefined),
          ...optionalFields(input.effort !== undefined ? { effort: input.effort } : undefined),
          ...optionalFields(input.writeMode !== undefined ? { writeMode: input.writeMode } : undefined),
        },
        this.scope(workspace),
      ),
    );
  }

  /** Stops an active subagent in the given workspace. */
  async stop(workspace: Workspace, rawAgentId: string): Promise<LocalAgentRecord> {
    const client = this.getClient();
    const agentId = normalizeAgentId(rawAgentId);

    return unwrapAgentResult(await client.stopAgent(agentId, this.scope(workspace)));
  }

  /** Starts or resumes a workflow run scoped to the given workspace. */
  async runWorkflow(workspace: Workspace, input: WorkflowRunBridgeInput): Promise<WorkflowRun> {
    const client = this.getClient();
    const scope = this.scope(workspace);

    return unwrapAgentResult(
      await client.runWorkflow({
        workspaceRoot: scope.workspaceRoot,
        ...optionalFields(scope.workspaceId !== undefined ? { workspaceId: scope.workspaceId } : undefined),
        ...optionalFields(input.source !== undefined ? { source: input.source } : undefined),
        ...optionalFields(input.name !== undefined ? { name: input.name } : undefined),
        ...optionalFields(input.args !== undefined ? { args: input.args } : undefined),
        ...optionalFields(input.resume !== undefined ? { resume: input.resume } : undefined),
        ...optionalFields(input.writeMode !== undefined ? { writeMode: input.writeMode } : undefined),
      }),
    );
  }

  /** Cancels a workflow run in the given workspace. */
  async cancelWorkflow(workspace: Workspace, workflowId: string): Promise<WorkflowRun> {
    return unwrapAgentResult(await this.getClient().cancelWorkflow(workflowId, this.scope(workspace)));
  }

  private assertEnabled(): void {
    if (!this.options.config.subagents.enabled) {
      throw new Error("Subagents are disabled in DevSpace configuration.");
    }
  }

  private getClient(): AgentClientLike {
    this.assertEnabled();

    if (!this.client) {
      this.client = this.options.clientFactory
        ? this.options.clientFactory()
        : createLocalAgentClient(toAgentConfig(this.options.config));
    }

    return this.client;
  }

  private scope(workspace: Workspace): LocalAgentWorkspaceScope {
    return {
      workspaceRoot: workspace.root,
      workspaceId: workspace.id,
    };
  }
}

function normalizeWorktreeOption(
  worktree: boolean | { branch?: string } | undefined,
): { branch?: string } | undefined {
  if (worktree === undefined || worktree === false) return undefined;

  if (worktree === true) return {};

  return worktree;
}

function abortReasonError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }

  return new Error(
    signal.reason !== undefined ? String(signal.reason) : "Operation aborted.",
    { cause: signal.reason },
  );
}

async function raceWithAbortSignal<T>(
  operation: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) {
    return operation();
  }

  if (signal.aborted) {
    throw abortReasonError(signal);
  }

  let onAbort: (() => void) | undefined;

  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(abortReasonError(signal));
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });

  const pending = operation();
  void pending.catch(() => {});

  try {
    return await Promise.race([pending, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
