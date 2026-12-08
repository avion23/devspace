import * as z from "zod/v4";
import { subagentsConfigSchema } from "./local-agent-config.js";

export const DEVSPACE_CONFIG_VERSION = 1 as const;

export const DEVSPACE_CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/Waishnav/devspace/main/schema/v1/devspace.schema.json";

const serverConfigSchema = z.object({
  host: z.string().trim().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65_535).default(7676),
  publicBaseUrl: z.string().url().nullable().default(null),
  allowedHosts: z.array(z.string().trim().min(1)).default([]),
  // DevSpace normally runs behind one local reverse proxy; trust only the
  // loopback hop it appends. Set false when clients connect directly.
  trustProxy: z.union([z.boolean(), z.literal("loopback")]).default("loopback"),
}).strict().prefault({});

const workspacesConfigSchema = z.object({
  allowedRoots: z.array(z.string().trim().min(1)).default([]),
  worktreeRoot: z.string().trim().min(1).default("~/.devspace/worktrees"),
}).strict().prefault({});

const storageConfigSchema = z.object({
  stateDir: z.string().trim().min(1).default("~/.local/share/devspace"),
}).strict().prefault({});

const toolsConfigSchema = z.object({
  mode: z.enum(["claude", "codex"]).optional().meta({
    description:
      "Optional override. When unset, DevSpace picks the tool surface from the connecting MCP host.",
  }),
  codeMode: z.boolean().default(true).describe(
    "Expose execute/poll_execution/cancel_execution Code Mode tools instead of individual file/shell MCP tools.",
  ),
}).strict().prefault({});

const processesConfigSchema = z.object({
  defaultExecYieldMs: z.number().int().min(0).max(120_000).default(50_000)
    .describe("Default milliseconds to wait before returning a running session/script on start."),
  defaultPollYieldMs: z.number().int().min(0).max(120_000).default(50_000)
    .describe("Default milliseconds to wait before returning while polling a running session/script."),
  maxYieldMs: z.number().int().min(1_000).max(120_000).default(55_000)
    .describe("Maximum model-facing yield window in milliseconds for direct shell/poll and Code Mode calls."),
  defaultCommandTimeoutSeconds: z.number().int().min(1).max(7_200).default(900)
    .describe("Default execution timeout in seconds for bash commands across polls."),
  maxCommandTimeoutSeconds: z.number().int().min(1).max(7_200).default(3_600)
    .describe("Maximum execution timeout in seconds allowed for bash commands."),
  maxScriptMs: z.number().int().min(1_000).max(2 * 60 * 60_000).default(60 * 60_000)
    .describe("Maximum lifetime in milliseconds for a Code Mode script and its synchronous inner commands."),
  completedSessionTtlMs: z.number().int().min(1_000).max(24 * 60 * 60_000).default(60 * 60_000)
    .describe("Milliseconds to retain completed process sessions and Code Mode execution results."),
}).strict().refine(
  (processes) => processes.defaultExecYieldMs <= processes.maxYieldMs
    && processes.defaultPollYieldMs <= processes.maxYieldMs,
  {
    message: "processes.defaultExecYieldMs and processes.defaultPollYieldMs must not exceed processes.maxYieldMs.",
  },
).refine(
  (processes) => processes.defaultCommandTimeoutSeconds <= processes.maxCommandTimeoutSeconds,
  {
    message: "processes.defaultCommandTimeoutSeconds must not exceed processes.maxCommandTimeoutSeconds.",
  },
).refine(
  (processes) => processes.maxCommandTimeoutSeconds * 1_000 <= processes.maxScriptMs,
  {
    message: "processes.maxCommandTimeoutSeconds * 1000 must not exceed processes.maxScriptMs.",
  },
).prefault({});

const uiConfigSchema = z.object({
  // Host-rendered widgets are opt-in on this fork.
  enabled: z.boolean().default(false),
}).strict().prefault({});

const artifactsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxFileBytes: z.number().int().positive().default(100 * 1024 * 1024),
}).strict().prefault({});

const activityConfigSchema = z.object({
  enabled: z.boolean().default(true)
    .describe("Record workspace tool calls, with their arguments and results, in the local state database."),
  maxTurns: z.number().int().positive().default(200)
    .describe("Closed turns kept per workspace. Older turns and their tool calls are deleted."),
}).strict().prefault({});

const skillsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  paths: z.array(z.string().trim().min(1)).default([]),
  agentDir: z.string().trim().min(1).default("~/.codex"),
}).strict().prefault({});

const loggingConfigSchema = z.object({
  level: z.enum(["silent", "error", "warn", "info", "debug"]).default("info"),
  format: z.enum(["json", "pretty"]).default("json"),
  requests: z.boolean().default(true),
  assets: z.boolean().default(false),
  toolCalls: z.boolean().default(true),
  shellCommands: z.boolean().default(false),
}).strict().prefault({});

const oauthConfigSchema = z.object({
  accessTokenTtlSeconds: z.number().int().positive().default(60 * 60),
  refreshTokenTtlSeconds: z.number().int().positive().default(30 * 24 * 60 * 60),
  refreshTokenAbsoluteTtlSeconds: z.number().int().positive().nullable().default(null)
    .describe("Optional absolute lifetime for a refresh-token grant, measured from its first token issuance."),
  refreshTokenGraceSeconds: z.number().int().min(0).max(600).default(30)
    .describe("Allow refresh-token retries for up to this many seconds after rotation. Zero consumes tokens immediately."),
  maxRegisteredClients: z.number().int().positive().default(100)
    .describe("Maximum number of OAuth clients that may be registered."),
  scopes: z.array(z.string().trim().min(1)).min(1).default(["devspace"]),
  allowedResourceUrls: z.array(z.string().trim().url().refine((value) => {
    const url = URL.parse(value);

    return url !== null && (url.protocol === "https:"
      || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  }, "Resource URLs must use HTTPS, or HTTP on localhost, 127.0.0.1, or [::1]")
    .describe("Exact resource URL: HTTPS, or HTTP on localhost, 127.0.0.1, or [::1]."))
    .default([]),
  allowedRedirectHosts: z.array(z.string().trim().min(1)).min(1).default([
    "chatgpt.com",
    "claude.ai",
    "claude.com",
    "localhost",
    "127.0.0.1",
  ]),
}).strict().prefault({});

export const devspaceConfigSchema = z.object({
  $schema: z.string().url().default(DEVSPACE_CONFIG_SCHEMA_URL),
  configVersion: z.literal(DEVSPACE_CONFIG_VERSION),
  server: serverConfigSchema,
  workspaces: workspacesConfigSchema,
  storage: storageConfigSchema,
  tools: toolsConfigSchema,
  processes: processesConfigSchema,
  ui: uiConfigSchema,
  activity: activityConfigSchema,
  artifacts: artifactsConfigSchema,
  skills: skillsConfigSchema,
  // Absent means "never configured", which differs from an explicit `enabled: false`.
  subagents: subagentsConfigSchema.optional(),
  logging: loggingConfigSchema,
  oauth: oauthConfigSchema,
}).strict();

export type DevspaceConfig = z.output<typeof devspaceConfigSchema>;

export type DevspaceConfigInput = z.input<typeof devspaceConfigSchema>;

export function defaultDevspaceConfig(): DevspaceConfig {
  return devspaceConfigSchema.parse({ configVersion: DEVSPACE_CONFIG_VERSION });
}

export function devspaceConfigJsonSchema() {
  return {
    $id: DEVSPACE_CONFIG_SCHEMA_URL,
    title: "DevSpace configuration",
    description: "Versioned configuration for a local DevSpace MCP server.",
    ...z.toJSONSchema(devspaceConfigSchema, {
      target: "draft-2020-12",
      io: "input",
    }),
  };
}
