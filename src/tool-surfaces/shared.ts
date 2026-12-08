import { AsyncLocalStorage } from "node:async_hooks";
import { parsePatch } from "diff";
import * as z from "zod/v4";
import { logEvent, commandPreview } from "../logger.js";
import type { ServerConfig } from "../config.js";
import type { JsonObject } from "../json-value.js";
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

/** One host tool call in flight; `logged` records whether its `tool_call` event has been emitted. */
const hostToolCalls = new AsyncLocalStorage<{ logged: boolean }>();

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

  const { command, ...safeFields } = fields;
  logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
    ...safeFields,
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
      durationMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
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
  const hostCall = { logged: false };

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
