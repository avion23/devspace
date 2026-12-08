import type { JsonValue } from "../json-value.js";
import type { LocalAgentTurnEvents, LocalAgentTurnEventsQuery } from "../local-agent-manager.js";
import type { LocalAgentDriverKind } from "../local-agent-provider.js";
import type { LocalAgentWriteMode } from "../local-agent-runtime.js";
import type { LocalAgentRecord, LocalAgentStatus } from "../local-agent-store.js";
import type { WorkflowFailure, WorkflowStatus, WorkflowWriteMode } from "../workflow-types.js";
import type { Workspace } from "../workspaces.js";
import type { JobSnapshot } from "./job-types.js";
import type { BudgetedOutput } from "./output-budget.js";

/** One usable profile or provider entry returned by `AgentTargetsSnapshot`. */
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

/** Input payload for launching a new subagent run. */
export interface AgentRunBridgeInput {
  target: string;
  prompt: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  requestId?: string;
  worktree?: boolean | { branch?: string };
}

/** Input payload for continuing an existing subagent. */
export interface AgentContinueBridgeInput {
  agentId: string;
  prompt: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
}

/** Input payload for starting or resuming a workflow run. */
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

/** Read-only port used by `read-plane` tools to inspect workspace job state and logs. */
export interface JobReadPort {
  list(workspace: Workspace, callerId: string, options?: { includeAgents?: boolean }): Promise<JobSnapshot[]>;
  getStatus(workspace: Workspace, handle: string, callerId: string): Promise<JobSnapshot>;
  readLog(
    workspace: Workspace,
    handle: string,
    callerId: string,
    options?: { maxBytes?: number; tailLines?: number },
  ): Promise<BudgetedOutput>;
}

/** Read-only port used by `read-plane` tools to inspect workspace subagents without mutating state. */
export interface AgentReadPort {
  isEnabled(): boolean;
  targets(workspace: Workspace): AgentTargetsSnapshot;
  list(workspace: Workspace): Promise<LocalAgentRecord[]>;
  listNormalized(workspace: Workspace): Promise<NormalizedAgentRecord[]>;
  show(workspace: Workspace, rawAgentId: string): Promise<LocalAgentRecord>;
  showNormalized(workspace: Workspace, rawAgentId: string): Promise<NormalizedAgentRecord>;
  events(workspace: Workspace, rawAgentId: string, query?: LocalAgentTurnEventsQuery): Promise<LocalAgentTurnEvents>;
}

/** Mutating port used by `write-plane` tools to launch, continue, stop, or cancel subagents and workflows. */
export interface AgentWritePort {
  isEnabled(): boolean;
  runNormalized(workspace: Workspace, input: AgentRunBridgeInput): Promise<NormalizedAgentRecord>;
  continueNormalized(workspace: Workspace, input: AgentContinueBridgeInput): Promise<NormalizedAgentRecord>;
  stopNormalized(workspace: Workspace, rawAgentId: string): Promise<NormalizedAgentRecord>;
  runWorkflowNormalized(workspace: Workspace, input: WorkflowRunBridgeInput): Promise<NormalizedWorkflowRun>;
  cancelWorkflowNormalized(workspace: Workspace, workflowId: string): Promise<NormalizedWorkflowRun>;
}
