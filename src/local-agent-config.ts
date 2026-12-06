import { optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { createHash } from "node:crypto";
import { childProcessEnvironment } from "./child-environment.js";
import * as z from "zod/v4";
import {
  defaultDriverForProviderId,
  isLegacyAcpDriverKind,
  LEGACY_ACP_DRIVER_KINDS,
  LOCAL_AGENT_DEFAULT_PROVIDER_IDS,
  LOCAL_AGENT_DRIVER_KINDS,
  type LocalAgentDriverKind,
  type LocalAgentProviderInstanceId,
} from "./local-agent-provider.js";

const environmentSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Invalid environment variable name"),
  z.string(),
);

const providerFields = {
  enabled: z.boolean(),
  model: z.string().trim().min(1).optional(),
  effort: z.string().trim().min(1).optional(),
  env: environmentSchema.optional(),
};

const commandSchema = z.string()
  .regex(/\S/, "Command must contain a non-whitespace character")
  .trim()
  .min(1)
  .optional();

const acpConfigSchema = z.object({
  args: z.array(z.string()).optional(),
  flavor: z.enum(LEGACY_ACP_DRIVER_KINDS).optional(),
}).strict();

const inputDriverKinds = [...LOCAL_AGENT_DRIVER_KINDS, ...LEGACY_ACP_DRIVER_KINDS] as const;

export const SUBAGENT_SANDBOX_MODES = ["auto", "full-access"] as const;

export type SubagentSandboxMode = typeof SUBAGENT_SANDBOX_MODES[number];

export const SUBAGENT_SANDBOX_FALLBACKS = ["fail", "worktree-embedded"] as const;

export type SubagentSandboxFallback = typeof SUBAGENT_SANDBOX_FALLBACKS[number];

const providerSchema = z.object({
  id: z.string().trim().min(1),
  driver: z.enum(inputDriverKinds).optional(),
  ...providerFields,
  command: commandSchema,
  config: acpConfigSchema.optional(),
  sandboxMode: z.enum(SUBAGENT_SANDBOX_MODES).optional()
    .describe("Codex only. \"full-access\" runs every turn without an OS sandbox; \"auto\" (default) picks the sandbox from the write mode."),
}).strict().superRefine((provider, context) => {
  const driver = provider.driver
    ? (isLegacyAcpDriverKind(provider.driver) ? "acp" : provider.driver)
    : defaultDriverForProviderId(provider.id);

  if (!driver) {
    context.addIssue({
      code: "custom",
      path: ["driver"],
      message: `Subagent provider instance ${provider.id} must declare a driver.`,
    });

    return;
  }

  if (driver !== "codex" && provider.sandboxMode !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["sandboxMode"],
      message: `${driver} does not support sandboxMode; it applies to codex providers only.`,
    });
  }

  if (driver !== "acp" && provider.config !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["config"],
      message: `${driver} does not support ACP config.`,
    });
  }

  const flavor = provider.config?.flavor
    ?? (provider.driver && isLegacyAcpDriverKind(provider.driver) ? provider.driver : undefined)
    ?? (isLegacyAcpDriverKind(provider.id) ? provider.id : undefined);

  if (driver === "acp" && flavor && provider.config?.args !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["config", "args"],
      message: `${flavor} sets its own ACP arguments for each write mode; config.args applies only to generic ACP providers.`,
    });
  }

  if (driver === "acp" && !provider.command && !isLegacyAcpDriverKind(provider.id)) {
    context.addIssue({
      code: "custom",
      path: ["command"],
      message: `ACP provider instance ${provider.id} must declare a command.`,
    });
  }
});

export const subagentsConfigSchema = z.object({
  enabled: z.boolean(),
  instructions: z.enum(["on-demand", "preload"]).default("on-demand"),
  providers: z.array(providerSchema),
  sandboxFallback: z.enum(SUBAGENT_SANDBOX_FALLBACKS).optional()
    .describe("When Linux user namespaces are denied: \"fail\" (default) refuses sandboxed Codex turns; \"worktree-embedded\" runs write turns from a managed worktree without an OS sandbox."),
}).strict().superRefine((value, context) => {
  const seen = new Set<LocalAgentProviderInstanceId>();

  for (const [index, provider] of value.providers.entries()) {
    if (seen.has(provider.id)) {
      context.addIssue({
        code: "custom",
        path: ["providers", index, "id"],
        message: `Duplicate subagent provider: ${provider.id}`,
      });
    }

    seen.add(provider.id);
  }
});

export const storedSubagentsConfigSchema = z.union([
  z.boolean(),
  subagentsConfigSchema,
]);

type ParsedSubagentProviderConfig = z.infer<typeof providerSchema>;

type ParsedSubagentsConfig = z.infer<typeof subagentsConfigSchema>;

export interface SubagentProviderConfig extends Omit<ParsedSubagentProviderConfig, "driver"> {
  driver: LocalAgentDriverKind;
}

export interface SubagentsConfig extends Omit<ParsedSubagentsConfig, "providers"> {
  providers: SubagentProviderConfig[];
}

export type StoredSubagentsConfig = z.infer<typeof storedSubagentsConfigSchema>;

export function resolveSubagentsConfig(config: ParsedSubagentsConfig): SubagentsConfig {
  return {
    ...config,
    providers: config.providers.map((provider) => {
      const driver = provider.driver
        ? (isLegacyAcpDriverKind(provider.driver) ? "acp" : provider.driver)
        : defaultDriverForProviderId(provider.id)!;

      // `driver: "cursor"` (or a built-in id) predates generic ACP; keep it as the ACP flavor.
      const flavor = provider.config?.flavor
        ?? (provider.driver && isLegacyAcpDriverKind(provider.driver) ? provider.driver : undefined)
        ?? (isLegacyAcpDriverKind(provider.id) ? provider.id : undefined);

      return {
        ...provider,
        driver,
        ...optionalFields(driver === "acp" && flavor ? { config: { ...provider.config, flavor } } : undefined),
      };
    }),
  };
}

/** Built-in ids (`cursor`, `copilot`, `grok`) imply their flavor even when a config object omits it. */
export function subagentAcpFlavor(
  provider: Pick<SubagentProviderConfig, "id" | "config">,
): typeof LEGACY_ACP_DRIVER_KINDS[number] | undefined {
  return provider.config?.flavor ?? (isLegacyAcpDriverKind(provider.id) ? provider.id : undefined);
}

/** The server's default: delegation is an explicit opt-in. */
export function disabledSubagentsConfig(): ParsedSubagentsConfig {
  return { enabled: false, instructions: "on-demand", providers: [] };
}

/**
 * Used by `devspace agents` when config has no `subagents` key: every built-in provider is on
 * and availability is checked when a target is used. The list is static so the daemon's config
 * revision does not change with PATH.
 */
export function implicitSubagentsConfig(): SubagentsConfig {
  return {
    enabled: true,
    instructions: "on-demand",
    providers: LOCAL_AGENT_DEFAULT_PROVIDER_IDS.map((id) => ({
      id,
      driver: defaultDriverForProviderId(id)!,
      enabled: true,
    })),
  };
}

export function parseSubagentsConfig(value: WireInput): SubagentsConfig {
  return resolveSubagentsConfig(subagentsConfigSchema.parse(value));
}

export function subagentProviderConfig(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
): SubagentProviderConfig | undefined {
  return config.providers.find((entry) => entry.id === providerInstanceId);
}

export function isSubagentProviderEnabled(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
): boolean {
  return config.enabled && subagentProviderConfig(config, providerInstanceId)?.enabled === true;
}

export function localAgentProviderEnvironment(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const providerConfig = subagentProviderConfig(config, providerInstanceId);
  const env = childProcessEnvironment({ ...inherited, ...providerConfig?.env });
  const commandVariable = providerConfig ? providerCommandVariable(providerConfig.driver) : undefined;
  const command = providerConfig?.command;

  if (commandVariable && command) env[commandVariable] = command;

  return env;
}

export function localAgentProviderEnvironmentOverrides(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
) {
  const env = { ...subagentProviderConfig(config, providerInstanceId)?.env };
  delete env.DEVSPACE_OAUTH_OWNER_TOKEN;

  return env;
}

export function providerCommandVariable(driver: LocalAgentDriverKind): string | undefined {
  switch (driver) {
    case "codex": return "CODEX_COMMAND";
    case "claude": return "CLAUDE_COMMAND";
    case "pi": return "PI_COMMAND";
    case "opencode": return "OPENCODE_COMMAND";
    case "acp":
      return undefined;
  }
}

export function localAgentProviderConfigRevision(config: SubagentsConfig): string {
  const providers = [...config.providers]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((provider) => ({
      id: provider.id,
      driver: provider.driver,
      enabled: provider.enabled,
      ...optionalFields(provider.model ? { model: provider.model } : undefined),
      ...optionalFields(provider.effort ? { effort: provider.effort } : undefined),
      ...optionalFields("command" in provider && provider.command ? { command: provider.command } : undefined),
      ...optionalFields(provider.env && Object.keys(provider.env).length > 0 ? {
            env: Object.fromEntries(
              Object.entries(provider.env).sort(([left], [right]) => left.localeCompare(right)),
            ),
          } : undefined),
      ...optionalFields(provider.config ? { config: provider.config } : undefined),
      ...optionalFields(provider.sandboxMode ? { sandboxMode: provider.sandboxMode } : undefined),
    }));

  return createHash("sha256")
    .update(JSON.stringify({
      enabled: config.enabled,
      providers,
      ...optionalFields(config.sandboxFallback ? { sandboxFallback: config.sandboxFallback } : undefined),
    }))
    .digest("hex");
}
