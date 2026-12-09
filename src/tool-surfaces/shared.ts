import { AsyncLocalStorage } from "node:async_hooks";
import { parsePatch } from "diff";
import * as z from "zod/v4";
import { logEvent, commandPreview } from "../logger.js";
import type { ServerConfig } from "../config.js";
import { isJsonString, isObjectValue, optionalFields } from "../json-value.js";
import type { JsonObject, WireInput } from "../json-value.js";
import {
  WORKSPACE_APP_URI,
  type DiffStats,
  type ToolContent,
  type ToolLogFields,
  type ToolWidgetDescriptorMeta,
} from "./types.js";

type ZodObjectSpec = Parameters<typeof z.object>[0];

export function resultOutputSchema(extra: ZodObjectSpec = {}): ZodObjectSpec {
  return {
    result: z
      .string()
      .describe(
        "Model-readable result text for follow-up reasoning and plain MCP hosts.",
      ),
    ...extra,
  };
}

export function workspaceAppDescriptorMeta(config: ServerConfig): ToolWidgetDescriptorMeta {
  if (!config.uiEnabled) return { _meta: {} };

  return {
    _meta: {
      ui: {
        resourceUri: WORKSPACE_APP_URI,
        visibility: ["model"],
      },
    },
  };
}

type ErrorRedactor = (message: string) => string;

/**
 * One host tool call in flight. `logged` records whether its `tool_call` event has been emitted.
 * `redactors` holds the redaction of every inner call that failed inside it: a script that does not
 * catch such a failure fails with the same text, and the host call's own event must not carry it either.
 */
const hostToolCalls = new AsyncLocalStorage<{ logged: boolean; redactors: ErrorRedactor[] }>();

const MAX_LOGGED_ERROR_CHARS = 240;

function errorPreview(text: string): string | undefined {
  const normalized = text.replace(/\s+/g, " ").trim();

  if (!normalized) return undefined;

  return normalized.length > MAX_LOGGED_ERROR_CHARS ? `${normalized.slice(0, MAX_LOGGED_ERROR_CHARS - 3)}...` : normalized;
}

export function logToolCall(config: ServerConfig, fields: ToolLogFields): void {
  const hostCall = hostToolCalls.getStore();

  if (hostCall) hostCall.logged = true;

  if (!config.logging.toolCalls) return;

  const { command, error, cancelled, ...safeFields } = fields;
  const level = fields.success ? "info" : cancelled ? "debug" : "warn";

  const redactedError = error === undefined
    ? undefined
    : (hostCall?.redactors ?? []).reduce((text, redact) => redact(text), error);

  logEvent(config.logging, level, "tool_call", {
    ...safeFields,
    ...optionalFields(cancelled ? { cancelled: true } : undefined),
    error: redactedError === undefined ? undefined : errorPreview(redactedError),
    commandPreview:
      config.logging.shellCommands && command
        ? commandPreview(command)
        : undefined,
  });
}

export async function runLoggedToolOperation<T>(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  startedAt: number,
  operation: () => Promise<T>,
  resultFields?: (result: T) => Partial<ToolLogFields>,
  loggedError: ErrorRedactor = (message) => message,
  signal?: AbortSignal,
): Promise<T> {
  try {
    const result = await operation();
    const resultMetadata = resultFields?.(result);
    logToolCall(config, {
      ...fields,
      ...resultMetadata,
      success: resultMetadata?.success ?? true,
      durationMs: Math.round(performance.now() - startedAt),
    });

    return result;
  } catch (error) {
    logToolCall(config, {
      ...fields,
      success: false,
      ...optionalFields(signal?.aborted ? { cancelled: true } : undefined),
      durationMs: Math.round(performance.now() - startedAt),
      error: loggedError(error instanceof Error ? error.message : String(error)),
    });
    throw error;
  }
}

/** The argument-derived fields a plane tool may log. Everything else a call carries stays out of the log. */
export type SafeToolLogFields = Pick<ToolLogFields, "path" | "op" | "id" | "target">;

/** For a tool none of whose arguments is logged. */
export const noSafeFields = (): SafeToolLogFields => ({});

const REDACTED_ARGUMENT = "[redacted]";

/**
 * An argument string at least this long is cut wherever it occurs. A shorter one is cut only where
 * it stands as a whole token: cutting `e` out of every word would destroy the message and still
 * spell the argument out.
 */
const MIN_SUBSTRING_REDACTION_CHARS = 8;

const WORD_CHARACTER = "[\\p{L}\\p{N}_]";
const STARTS_WITH_WORD_CHARACTER = new RegExp(`^${WORD_CHARACTER}`, "u");
const ENDS_WITH_WORD_CHARACTER = new RegExp(`${WORD_CHARACTER}$`, "u");

/** Every non-empty string inside an argument value, however deeply nested. */
function stringLeaves(value: WireInput): string[] {
  if (isJsonString(value)) return value.length > 0 ? [value] : [];

  if (!isObjectValue(value)) return [];

  return Object.values(value).flatMap(stringLeaves);
}

/** Regular-expression source matching one argument string literally, where it may be cut. */
function redactionSource(secret: string): string {
  const literal = secret.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

  if (secret.length >= MIN_SUBSTRING_REDACTION_CHARS) return literal;

  const before = STARTS_WITH_WORD_CHARACTER.test(secret) ? `(?<!${WORD_CHARACTER})` : "";
  const after = ENDS_WITH_WORD_CHARACTER.test(secret) ? `(?!${WORD_CHARACTER})` : "";

  return `${before}${literal}${after}`;
}

/**
 * Cuts out of an error text every argument string that was not declared safe, verbatim or as JSON
 * escapes it. Errors echo their input (an invalid search pattern, a rejected prompt), and that echo
 * must not reach the log. One pass over the text, so no argument can match inside a placeholder.
 * An echo the error itself shortened or otherwise transformed is not recognized.
 */
function argumentRedactor(args: PlaneToolArguments, safeValues: ReadonlySet<string>): ErrorRedactor {
  const echoes = new Set(
    stringLeaves(args)
      .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
      .filter((value) => !safeValues.has(value)),
  );

  if (echoes.size === 0) return (message) => message;

  // Longest first: at one position the alternation must take the whole argument, not a prefix of it.
  const pattern = new RegExp([...echoes].sort((left, right) => right.length - left.length).map(redactionSource).join("|"), "gu");

  return (message) => message.replace(pattern, REDACTED_ARGUMENT);
}

/** Arguments of a plane tool call: every plane tool is workspace-scoped. */
interface PlaneToolArguments {
  workspace_id: string;
}

/** Extra context passed to plane tool handlers, carrying an optional cancellation signal. */
export interface PlaneToolExtra {
  signal?: AbortSignal;
}

type PlaneToolHandler<A, X, R> = (args: A, extra: X) => Promise<R>;

/**
 * Returns the wrapper a plane uses on each of its tool handlers so that every inner Code Mode call
 * emits one `tool_call` event, on success and on failure. The event carries the tool name, the
 * workspace and the fields `safeFields` selects; no other argument value is logged, not even
 * through an error message, in this event or in that of the host call a failure propagates to.
 * Without a config the handlers run unlogged.
 */
export function planeToolLogger(config: ServerConfig | undefined) {
  return <A extends PlaneToolArguments, X extends PlaneToolExtra = PlaneToolExtra, R = WireInput>(
    tool: string,
    safeFields: (args: A) => SafeToolLogFields,
    handler: PlaneToolHandler<A, X, R>,
  ): PlaneToolHandler<A, X, R> => {
    if (!config) return handler;

    return (args, extra) => {
      const safe = safeFields(args);
      const safeValues = new Set([args.workspace_id, ...stringLeaves(safe)]);

      return runLoggedToolOperation(
        config,
        { tool, workspaceId: args.workspace_id, ...safe },
        performance.now(),
        () => handler(args, extra),
        undefined,
        (message) => {
          const redact = argumentRedactor(args, safeValues);

          hostToolCalls.getStore()?.redactors.push(redact);

          return redact(message);
        },
        extra?.signal,
      );
    };
  };
}

/**
 * Guarantees a `tool_call` event for a host tool call. A handler that logs its own outcome keeps
 * its richer event; one that throws, or returns, before logging anything gets this one instead,
 * so a failed call can no longer vanish from the log. `failed` classifies a returned result.
 */
export async function ensureToolCallLogged<T>(
  config: ServerConfig,
  fields: Pick<ToolLogFields, "tool" | "workspaceId">,
  operation: () => Promise<T>,
  failed: (result: T) => boolean,
): Promise<T> {
  const startedAt = performance.now();
  const hostCall = { logged: false, redactors: [] };

  try {
    const result = await hostToolCalls.run(hostCall, operation);

    if (!hostCall.logged) {
      logToolCall(config, { ...fields, success: !failed(result), durationMs: Math.round(performance.now() - startedAt) });
    }

    return result;
  } catch (error) {
    if (!hostCall.logged) {
      logToolCall(config, {
        ...fields,
        success: false,
        durationMs: Math.round(performance.now() - startedAt),
        error: errorPreview(error instanceof Error ? error.message : String(error)),
      });
    }

    throw error;
  }
}

/**
 * Logs a call the MCP SDK rejected before any handler ran because its arguments did not match the
 * tool's input schema. `detail` names the offending fields and never carries argument values.
 */
export function logRejectedToolCall(config: ServerConfig, tool: string, detail: string): void {
  logToolCall(config, { tool, success: false, durationMs: 0, error: errorPreview(`Invalid arguments: ${detail}`) });
}

export function contentText(content: ToolContent[]): string {
  return content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
}

function toolErrorPreview(content: ToolContent[]): string | undefined {
  return errorPreview(contentText(content));
}

export function logFailedToolResponse(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  content: ToolContent[],
  startedAt: number,
): void {
  logToolCall(config, {
    ...fields,
    success: false,
    durationMs: Math.round(performance.now() - startedAt),
    error: toolErrorPreview(content),
  });
}

export function textBlock(text: string): ToolContent {
  return { type: "text", text };
}

/**
 * Tool result whose structured payload is the single source of truth. The text block carries
 * the same JSON once, for hosts that read only `content`; nothing is duplicated inside the payload.
 */
export function structuredJsonResult<T extends JsonObject>(payload: T) {
  return {
    content: [textBlock(JSON.stringify(payload))],
    structuredContent: payload,
  };
}

export function countDiffStats(diff: string | undefined): DiffStats {
  if (!diff) return { additions: 0, removals: 0 };

  let additions = 0;
  let removals = 0;

  // Count hunk lines only: a changed content line that itself starts with
  // "++" or "--" begins with "+++"/"---" in the patch and is not a header.
  for (const patch of parsePatch(diff)) {
    for (const hunk of patch.hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith("+")) additions++;

        if (line.startsWith("-")) removals++;
      }
    }
  }

  return { additions, removals };
}
