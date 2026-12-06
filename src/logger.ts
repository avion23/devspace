import { AsyncLocalStorage } from "node:async_hooks";
import { isJsonNumber, isJsonString, optionalFields } from "./json-value.js";
import type { JsonObject, WireInput } from "./json-value.js";
import type { Request } from "express";

export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

export type LogFormat = "json" | "pretty";

export type TrustProxyMode = boolean | "loopback";

export interface LoggingConfig {
  level: LogLevel;
  format: LogFormat;
  requests: boolean;
  assets: boolean;
  toolCalls: boolean;
  shellCommands: boolean;
  trustProxy: TrustProxyMode;
}

export interface LogContext {
  requestId?: string;
  clientId?: string;
}

type LogFields = JsonObject;

const LEVEL_WEIGHT = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
} satisfies Record<LogLevel, number>;

const logContextStorage = new AsyncLocalStorage<LogContext>();

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  return logContextStorage.run({ ...context }, fn);
}

export function getLogContext(): LogContext | undefined {
  return logContextStorage.getStore();
}

export function updateLogContext(patch: LogContext): void {
  const store = logContextStorage.getStore();

  if (!store) return;

  if (patch.requestId !== undefined) store.requestId = patch.requestId;

  if (patch.clientId !== undefined) store.clientId = patch.clientId;
}

export function shouldLog(config: LoggingConfig, level: Exclude<LogLevel, "silent">): boolean {
  return LEVEL_WEIGHT[config.level] >= LEVEL_WEIGHT[level];
}

export function logEvent(
  config: LoggingConfig,
  level: Exclude<LogLevel, "silent">,
  event: string,
  fields: LogFields = {},
): void {
  if (!shouldLog(config, level)) return;

  const context = logContextStorage.getStore();

  const entry: LogFields = {
    ts: new Date().toISOString(),
    level,
    event,
    ...optionalFields(context?.requestId ? { requestId: context.requestId } : undefined),
    ...optionalFields(context?.clientId ? { clientId: context.clientId } : undefined),
    ...fields,
  };

  const line = config.format === "pretty" ? formatPretty(entry) : JSON.stringify(entry);

  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function requestIp(req: Request, trustProxy: TrustProxyMode): string | undefined {
  // "loopback" lets Express resolve req.ip from hops appended by a local proxy;
  // the raw headers here would return client-supplied values.
  if (trustProxy === true) {
    const cfConnectingIp = firstHeaderValue(req.header("cf-connecting-ip"));

    if (cfConnectingIp) return cfConnectingIp;

    const forwardedFor = firstHeaderValue(req.header("x-forwarded-for"));

    if (forwardedFor) return forwardedFor;
  }

  return req.ip ?? req.socket.remoteAddress;
}

export function requestPath(req: Request): string {
  return req.path || req.url.split("?")[0] || req.url;
}

export function commandPreview(command: string): string {
  const normalized = command.replace(/\s+/g, " ").trim();

  return normalized.length > 120 ? `${normalized.slice(0, 117)}...` : normalized;
}

function firstHeaderValue(value: string | undefined): string | undefined {
  return value?.split(",")[0]?.trim() || undefined;
}

function formatPretty(entry: LogFields): string {
  const ts = String(entry.ts);
  const level = String(entry.level).toUpperCase().padEnd(5);
  const event = String(entry.event);
  const parts: string[] = [`${ts} [${level}] ${event}`];

  if (isJsonString(entry.requestId)) {
    parts.push(`req=${entry.requestId.slice(0, 8)}`);
  }

  if (isJsonString(entry.clientId)) {
    parts.push(`client=${formatPrettyValue(entry.clientId)}`);
  }

  if (isJsonNumber(entry.durationMs)) {
    parts.push(`${entry.durationMs}ms`);
  }

  const omittedKeys = new Set(["ts", "level", "event", "requestId", "clientId", "durationMs"]);

  for (const [key, value] of Object.entries(entry)) {
    if (omittedKeys.has(key) || value === undefined) continue;
    parts.push(`${key}=${formatPrettyValue(value)}`);
  }

  return parts.join(" ");
}

function formatPrettyValue(value: WireInput): string {
  if (isJsonString(value)) {
    return /^[A-Za-z0-9._:/@-]+$/.test(value) ? value : JSON.stringify(value);
  }

  return JSON.stringify(value);
}
