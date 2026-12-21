import * as z from "zod/v4";
import { jsonValueSchema } from "../json-value.js";
import { JOB_KINDS } from "./handles.js";

/** Zod schema for supported CQRS job kinds. */
export const jobKindSchema = z.enum(JOB_KINDS);

/** Zod schema for normalized job execution states. */
export const jobStatusSchema = z.enum(["running", "completed", "failed", "cancelled"]);

/** Normalized execution state of a CQRS job. */
export type JobStatus = z.infer<typeof jobStatusSchema>;

/** Zod schema for `wait` barrier semantics across one or more jobs. */
export const waitModeSchema = z.enum(["any", "all"]);

/** Barrier mode controlling when `wait` returns (`any` vs `all` jobs). */
export type WaitMode = z.infer<typeof waitModeSchema>;

/** Zod schema summarizing a tool invocation recorded by an execution job. */
export const jobCallSummarySchema = z.object({
  tool: z.string(),
  status: z.enum(["ok", "error", "cancelled"]),
  duration_ms: z.number(),
});

/** Summary of a single tool invocation made by an execution job. */
export type JobCallSummary = z.infer<typeof jobCallSummarySchema>;

/** Composable Zod field map for `JobSnapshot` MCP structured outputs. */
export const jobSnapshotFields = {
  id: z.string(),
  kind: jobKindSchema,
  status: jobStatusSchema,
  running: z.boolean(),
  summary: z.string().optional(),
  result: jsonValueSchema.optional(),
  output: z.array(z.string()).optional(),
  error: z.string().optional(),
  calls: z.array(jobCallSummarySchema).optional(),
  worktree: z.string().optional(),
  branch: z.string().optional(),
  turn_id: z.string().optional(),
  exit_code: z.number().int().nullable().optional(),
  log_available: z.boolean().optional(),
  active_process_ids: z.array(z.string()).optional(),
  log_tail: z.string().optional(),
};

/** Zod schema for a normalized job status snapshot. */
export const jobSnapshotSchema = z.object(jobSnapshotFields);

/** Normalized snapshot describing the current or terminal state of a job. */
export type JobSnapshot = z.infer<typeof jobSnapshotSchema>;

/** Composable Zod field map for `WaitResult` MCP structured outputs. */
export const waitResultFields = {
  done: z.boolean(),
  mode: waitModeSchema,
  completed_ids: z.array(z.string()),
  running_ids: z.array(z.string()),
  jobs: z.array(jobSnapshotSchema),
};

/** Zod schema for the result returned by waiting on one or more jobs. */
export const waitResultSchema = z.object(waitResultFields);

/** Aggregate result returned when waiting on one or more jobs. */
export type WaitResult = z.infer<typeof waitResultSchema>;

/** Return whether a job status represents a terminal lifecycle state. */
export function isTerminalJobStatus(status: JobStatus): boolean {
  switch (status) {
    case "running":
      return false;
    case "completed":
    case "failed":
    case "cancelled":
      return true;
  }
}
