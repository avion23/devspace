import { validateAgentId } from "../local-agent-id.js";

/** Supported asynchronous job domains in DevSpace; the single source for `JobKind` and its schema. */
export const JOB_KINDS = ["execution", "agent", "workflow", "process"] as const;

/** One asynchronous job domain. */
export type JobKind = (typeof JOB_KINDS)[number];

/** Parsed representation of an external CQRS job handle. */
export type ParsedJobHandle =
  | { kind: "execution"; id: string; rawId: string }
  | { kind: "process"; id: string; sessionId: number }
  | { kind: "workflow"; id: string; rawId: string }
  | { kind: "agent"; id: string; rawId: string };

const EXECUTION_PREFIX = "exec_";
const PROCESS_PREFIX = "proc_";
const WORKFLOW_PREFIX = "wfl_";
const RUNTIME_WORKFLOW_PREFIX = "wf_";
const GENERATED_AGENT_PREFIX = "agt_";
const CUSTOM_AGENT_PREFIX = "agent:";
const POSITIVE_CANONICAL_INTEGER = /^[1-9]\d*$/;

const RESERVED_REQUEST_ID_PREFIXES = [
  EXECUTION_PREFIX,
  PROCESS_PREFIX,
  WORKFLOW_PREFIX,
  RUNTIME_WORKFLOW_PREFIX,
  CUSTOM_AGENT_PREFIX,
] as const;

/** Canonical deduplication key unifying equivalent handles (such as agent aliases). */
export function canonicalHandleKey(parsed: ParsedJobHandle): string {
  switch (parsed.kind) {
    case "execution":
    case "workflow":
    case "agent":
      return `${parsed.kind}:${parsed.rawId}`;
    case "process":
      return `${parsed.kind}:${parsed.sessionId}`;
  }
}

/** Format an execution ID as an `exec_`-prefixed job handle. */
export function formatExecutionHandle(uuidOrId: string): string {
  if (uuidOrId.length === 0 || uuidOrId === EXECUTION_PREFIX) {
    throw new Error("Execution id must be non-empty.");
  }

  return uuidOrId.startsWith(EXECUTION_PREFIX) ? uuidOrId : `${EXECUTION_PREFIX}${uuidOrId}`;
}

/** Whether `handle` is in the execution namespace; lets edges tag logs without re-deriving the prefix. */
export function isExecutionHandle(handle: string): boolean {
  return handle.startsWith(EXECUTION_PREFIX) && handle.length > EXECUTION_PREFIX.length;
}

/** Format a positive safe integer process session ID as a `proc_`-prefixed job handle. */
export function formatProcessHandle(sessionId: number): string {
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
    throw new Error(`Process session id must be a positive safe integer; received ${sessionId}.`);
  }

  return `${PROCESS_PREFIX}${sessionId}`;
}

/** Format an internal (`agt_...`) or caller-supplied agent ID as an agent job handle. */
export function formatAgentHandle(agentId: string): string {
  if (agentId.startsWith(GENERATED_AGENT_PREFIX)) {
    if (agentId.length <= GENERATED_AGENT_PREFIX.length) {
      throw new Error(`Agent id must be non-empty after "${GENERATED_AGENT_PREFIX}".`);
    }

    return agentId;
  }

  validateAgentId(agentId);

  return `${CUSTOM_AGENT_PREFIX}${agentId}`;
}

/** Format a daemon workflow run ID (`wfl_...` or `wf_...`) as a workflow job handle. */
export function formatWorkflowHandle(workflowId: string): string {
  const parsed = parseJobHandle(workflowId);

  if (parsed.kind !== "workflow") {
    throw new Error(`Workflow id must start with "${WORKFLOW_PREFIX}" or "${RUNTIME_WORKFLOW_PREFIX}"; received "${workflowId}".`);
  }

  return parsed.id;
}

/** Resolve an agent handle (`agent:<id>`, `agt_...`) or bare agent ID to the validated daemon agent ID. */
export function normalizeAgentId(rawAgentId: string): string {
  const candidate = rawAgentId.startsWith(CUSTOM_AGENT_PREFIX)
    ? rawAgentId.slice(CUSTOM_AGENT_PREFIX.length)
    : rawAgentId;

  return validateAgentId(candidate);
}

/** Validate a custom agent request ID and reject prefixes reserved for job handle namespaces. */
export function validateCustomAgentRequestId(requestId: string): string {
  validateAgentId(requestId, "Request id");

  for (const prefix of RESERVED_REQUEST_ID_PREFIXES) {
    if (requestId.startsWith(prefix)) {
      throw new Error(`Request id cannot start with reserved prefix "${prefix}".`);
    }
  }

  return requestId;
}

/** Parse and validate a CQRS job handle into its domain kind and underlying identifier. */
export function parseJobHandle(handle: string): ParsedJobHandle {
  if (handle.length === 0) {
    throw new Error("Job handle must be a non-empty string.");
  }

  if (handle.startsWith(EXECUTION_PREFIX)) {
    const suffix = handle.slice(EXECUTION_PREFIX.length);

    if (suffix.length === 0) {
      throw new Error(`Malformed execution handle "${handle}": missing identifier after "${EXECUTION_PREFIX}".`);
    }

    return { kind: "execution", id: handle, rawId: handle };
  }

  if (handle.startsWith(PROCESS_PREFIX)) {
    const suffix = handle.slice(PROCESS_PREFIX.length);

    if (!POSITIVE_CANONICAL_INTEGER.test(suffix)) {
      throw new Error(`Malformed process handle "${handle}": expected positive integer without leading zeros.`);
    }

    const sessionId = Number(suffix);

    if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
      throw new Error(`Malformed process handle "${handle}": session id exceeds safe integer range.`);
    }

    return { kind: "process", id: handle, sessionId };
  }

  if (handle.startsWith(WORKFLOW_PREFIX) || handle.startsWith(RUNTIME_WORKFLOW_PREFIX)) {
    const prefix = handle.startsWith(WORKFLOW_PREFIX) ? WORKFLOW_PREFIX : RUNTIME_WORKFLOW_PREFIX;
    const suffix = handle.slice(prefix.length);

    if (suffix.length === 0) {
      throw new Error(`Malformed workflow handle "${handle}": missing identifier after "${prefix}".`);
    }

    return { kind: "workflow", id: handle, rawId: handle };
  }

  if (handle.startsWith(GENERATED_AGENT_PREFIX)) {
    const suffix = handle.slice(GENERATED_AGENT_PREFIX.length);

    if (suffix.length === 0) {
      throw new Error(`Malformed agent handle "${handle}": missing identifier after "${GENERATED_AGENT_PREFIX}".`);
    }

    return { kind: "agent", id: handle, rawId: handle };
  }

  if (handle.startsWith(CUSTOM_AGENT_PREFIX)) {
    const rawId = handle.slice(CUSTOM_AGENT_PREFIX.length);

    if (rawId.startsWith(GENERATED_AGENT_PREFIX)) {
      throw new Error(`Malformed agent handle "${handle}": use "${rawId}" directly without "${CUSTOM_AGENT_PREFIX}".`);
    }

    validateAgentId(rawId);

    return { kind: "agent", id: handle, rawId };
  }

  throw new Error(
    `Invalid job handle "${handle}": expected prefix "${EXECUTION_PREFIX}", "${PROCESS_PREFIX}", "${RUNTIME_WORKFLOW_PREFIX}", "${WORKFLOW_PREFIX}", "${GENERATED_AGENT_PREFIX}", or "${CUSTOM_AGENT_PREFIX}".`,
  );
}
