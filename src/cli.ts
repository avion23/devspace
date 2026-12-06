#!/usr/bin/env node
import { isJsonString } from "./json-value.js";
import { createRequire } from "node:module";
import { stdin as input, stdout as output } from "node:process";
import { resolve } from "node:path";
import * as prompts from "@clack/prompts";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { satisfies } from "semver";
import { extractJsonOption, printJson, runAgentsCommand } from "./agents-cli.js";
import { childProcessEnvironment } from "./child-environment.js";
import { loadConfig, normalizePublicBaseUrl, type ServerConfig } from "./config.js";
import { resolveCliWorkspaceContext } from "./cli-workspace.js";
import {
  getLocalAgentProviderAvailabilitySnapshot,
} from "./local-agent-availability.js";
import {
  buildLocalAgentProviderStatuses,
  formatLocalAgentProviderStatusSummary,
} from "./local-agent-catalog.js";
import { disabledSubagentsConfig, resolveSubagentsConfig } from "./local-agent-config.js";
import {
  type InitAnswers,
  type InitFlags,
  type OnboardingDestination,
  SUBAGENT_SKILL_INSTALL_COMMAND,
  isNonInteractiveInit,
  parseInitArgs,
  resolveInitAnswers,
  resolveOnboardingUsage,
  updateOnboardingSubagentsConfig,
  usesChatGpt,
  usesCodingAgents,
} from "./onboarding.js";
import {
  generateOwnerToken,
  loadDevspaceFiles,
  setDevspaceConfigValue,
  setDevspaceConfigValues,
  writeDevspaceAuth,
} from "./user-config.js";
import { expandHomePath } from "./roots.js";
import { readReviewRef } from "./review-checkpoints.js";
import { logEvent } from "./logger.js";
import { pruneStaleManagedWorktrees } from "./worktree-prune.js";
import { runWorkflowCommand } from "./workflow-cli.js";
import { workflowsEnabled } from "./workflow-flag.js";

type Command =
  | "serve"
  | "init"
  | "doctor"
  | "config"
  | "worktrees"
  | "agents"
  | "workflow"
  | "show-changes"
  | "help"
  | "version";

const require = createRequire(import.meta.url);

// SAFETY: package.json always declares engines.node; it is the single source for the supported range.
const SUPPORTED_NODE_RANGE = (require("../package.json") as { engines: { node: string } }).engines.node;

async function main(argv: string[]): Promise<void> {
  assertSupportedNode();

  const [rawCommand, ...args] = argv;
  const command = normalizeCommand(rawCommand);

  switch (command) {
    case "serve":
      await ensureConfigured();
      await serve();

      return;
    case "init":
      await runInit(parseInitArgs(args));

      return;
    case "doctor":
      await runDoctor();

      return;
    case "config":
      runConfigCommand(args);

      return;
    case "worktrees":
      await runWorktreesCommand(args);

      return;
    case "agents":
      await runAgentsCommand(args);

      return;
    case "workflow": {
      const { args: commandArgs, json } = extractJsonOption(args);
      await runWorkflowCommand(commandArgs, json);

      return;
    }

    case "show-changes":
      await runShowChanges(args);

      return;
    case "help":
      printHelp();

      return;
    case "version":
      printVersion();

      return;
  }
}

function normalizeCommand(command: string | undefined): Command {
  if (!command || command === "serve" || command === "start") return "serve";

  if (
    command === "init"
    || command === "doctor"
    || command === "config"
    || command === "worktrees"
    || command === "agents"
    || command === "show-changes"
  ) return command;

  if (command === "workflow" && workflowsEnabled()) return command;

  if (command === "help" || command === "--help" || command === "-h") return "help";

  if (command === "version" || command === "--version" || command === "-v") return "version";
  throw new Error(`Unknown command: ${command}`);
}

async function ensureConfigured(): Promise<void> {
  const files = loadDevspaceFiles();

  if (files.migratedLegacyConfig) {
    console.log(`Migrated legacy configuration to ${files.configPath}`);
  }

  if (files.configExists && files.authExists) return;

  if (process.env.DEVSPACE_OAUTH_OWNER_TOKEN) return;

  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      [
        "DevSpace is not configured and this terminal is non-interactive.",
        "",
        "Run:",
        "  devspace init",
        "",
        "Setup questions can also be answered with flags, for example:",
        "  devspace init --public-url https://your-tunnel-host.example.com --roots ~/work",
        "",
        "Or provide DEVSPACE_OAUTH_OWNER_TOKEN.",
      ].join("\n"),
    );
  }

  await runInit({ force: false, yes: false, json: false });
}

async function runInit(flags: InitFlags): Promise<void> {
  const files = loadDevspaceFiles();
  const nonInteractive = isNonInteractiveInit(flags, Boolean(input.isTTY && output.isTTY));

  if (!flags.force && files.configExists && files.authExists) {
    if (flags.json) {
      console.log(JSON.stringify({
        status: "already_configured",
        config_path: files.configPath,
        next_steps: ["Run `devspace init --force` with your answers to update it."],
      }, null, 2));
    } else {
      console.log(`DevSpace is already configured at ${files.dir}`);
      console.log("Run `devspace init --force` to update it.");
    }

    return;
  }

  const currentSubagents = resolveSubagentsConfig(files.config.subagents ?? disabledSubagentsConfig());
  const availability = getLocalAgentProviderAvailabilitySnapshot(process.env, currentSubagents);

  const configuredProviders = currentSubagents.providers
    .filter((provider) => provider.enabled)
    .map((provider) => provider.id);

  const defaults = {
    providers: configuredProviders.length > 0
      ? configuredProviders
      : availability.filter((provider) => provider.available).map((provider) => provider.name),
    knownProviders: availability.map((provider) => provider.name),
    roots: files.config.workspaces.allowedRoots,
    publicUrl: files.config.server.publicBaseUrl ?? null,
  };

  if (nonInteractive) {
    const answers = resolveInitAnswers(flags, defaults);
    const publicUrlError = answers.publicUrl ? validateRequiredPublicBaseUrl(answers.publicUrl) : undefined;

    if (publicUrlError) throw new Error(`--public-url: ${publicUrlError}`);
    const result = applyInitAnswers(files, currentSubagents, answers);

    const unavailable = availability
      .filter((provider) => result.providers.includes(provider.name) && !provider.available)
      .map((provider) => `${provider.name} (${provider.reason ?? "provider preflight failed"})`);

    printInitResult(result, files.authPath, unavailable, flags.json);

    return;
  }

  try {
    prompts.intro("DevSpace setup");
    const destinations: OnboardingDestination[] = [defaults.publicUrl ? "chatgpt" : "coding-agents"];
    // A person confirms the prompt's root, so the current directory is a fine suggestion there.
    const roots = defaults.roots.length > 0 ? defaults.roots : [process.cwd()];

    const result = applyInitAnswers(
      files,
      currentSubagents,
      await promptInitAnswers({ ...defaults, roots, destinations }, availability, files.config.server.port),
    );

    printInteractiveInitResult(result);
  } catch (error) {
    if (error instanceof SetupCancelledError) {
      prompts.cancel("Setup cancelled");

      return;
    }

    throw error;
  }
}

async function promptInitAnswers(
  defaults: { destinations: OnboardingDestination[]; providers: string[]; roots: string[]; publicUrl: string | null },
  availability: ReturnType<typeof getLocalAgentProviderAvailabilitySnapshot>,
  port: number,
): Promise<InitAnswers> {
  const destinationAnswer = await prompts.multiselect({
    message: "Where do you want to use DevSpace?",
    options: [
      {
        value: "chatgpt",
        label: "ChatGPT",
        hint: "Connect ChatGPT to projects on this computer.",
      },
      {
        value: "coding-agents",
        label: "Coding Agents",
        hint: "Use DevSpace from Codex, Claude Code, OpenCode, Pi, and similar tools.",
      },
    ],
    initialValues: defaults.destinations,
    required: true,
  });

  if (prompts.isCancel(destinationAnswer)) throw new SetupCancelledError();
  // SAFETY: The surrounding checks or construction already match this type.
  const usage = resolveOnboardingUsage(destinationAnswer as OnboardingDestination[]);
  let roots: string[] | undefined;
  let publicUrl: string | undefined;

  if (usesChatGpt(usage)) {
    const defaultRoots = defaults.roots.join(", ");

    roots = (await textPrompt({
      message: `Which project folders can DevSpace access? Press Enter to use ${defaultRoots}`,
      placeholder: defaultRoots,
      defaultValue: defaultRoots,
      validate: (value) => value?.trim() ? undefined : "Enter at least one project root.",
    })).split(",");

    prompts.note(
      [
        `Point your HTTPS tunnel or reverse proxy to http://127.0.0.1:${port}.`,
        "Paste its public URL below.",
        "",
        "Example: https://your-tunnel-host.example.com",
      ].join("\n"),
      "Connect ChatGPT",
    );
    publicUrl = await textPrompt({
      message: defaults.publicUrl
        ? `What public URL will ChatGPT connect to? Press Enter to keep ${defaults.publicUrl}`
        : "What public URL will ChatGPT connect to?",
      placeholder: defaults.publicUrl ?? "https://your-tunnel-host.example.com",
      defaultValue: defaults.publicUrl ?? "",
      validate: validateRequiredPublicBaseUrl,
    });
  }

  prompts.log.info(
    "DevSpace can delegate work to these agents from ChatGPT or another coding agent.",
  );

  const providerAnswer = await prompts.multiselect({
    message: "Which agents can DevSpace use as subagents?",
    options: availability.map((provider) => ({
      value: provider.name,
      label: provider.name,
      hint: provider.available
        ? provider.note ?? "available"
        : `unavailable: ${provider.reason ?? "provider preflight failed"}`,
    })),
    initialValues: defaults.providers,
    // An MCP host works without subagents, so only a subagents-only setup must pick one.
    required: !usesChatGpt(usage),
  });

  if (prompts.isCancel(providerAnswer)) throw new SetupCancelledError();

  // SAFETY: The surrounding checks or construction already match this type.
  return { usage, providers: providerAnswer as string[], roots, publicUrl };
}

interface InitResult {
  configPath: string;
  usage: InitAnswers["usage"];
  providers: string[];
  allowedRoots?: string[];
  publicBaseUrl?: string;
  ownerToken: string;
}

/** Persist setup answers, from prompts or flags, and return what was written. */
function applyInitAnswers(
  files: ReturnType<typeof loadDevspaceFiles>,
  currentSubagents: ReturnType<typeof resolveSubagentsConfig>,
  answers: InitAnswers,
): InitResult {
  const allowedRoots = answers.roots
    ?.map((root) => root.trim())
    .filter(Boolean)
    .map((root) => resolve(expandHomePath(root)));

  const publicBaseUrl = answers.publicUrl ? normalizePublicBaseUrl(answers.publicUrl) : undefined;
  const auth = { ownerToken: files.auth.ownerToken ?? generateOwnerToken() };

  setDevspaceConfigValues([
    { path: ["server", "port"], value: files.config.server.port },
    ...(publicBaseUrl ? [{ path: ["server", "publicBaseUrl"], value: publicBaseUrl }] : []),
    ...(allowedRoots ? [{ path: ["workspaces", "allowedRoots"], value: allowedRoots }] : []),
    { path: ["subagents"], value: updateOnboardingSubagentsConfig(currentSubagents, answers.providers) },
  ]);
  writeDevspaceAuth(auth);

  return {
    configPath: files.configPath,
    usage: answers.usage,
    providers: answers.providers,
    allowedRoots,
    publicBaseUrl,
    ownerToken: auth.ownerToken,
  };
}

function initNextSteps(result: InitResult): string[] {
  return [
    ...(usesChatGpt(result.usage) ? ["Run `devspace serve` (restart it if it is already running), then connect ChatGPT."] : []),
    ...(usesCodingAgents(result.usage) ? [`Install the Subagents skill: ${SUBAGENT_SKILL_INSTALL_COMMAND}`] : []),
  ];
}

/** `devspace init --json` output; the MCP fields appear only when an MCP host is set up. */
interface InitReport {
  status: "configured";
  config_path: string;
  providers: string[];
  unavailable_providers: string[];
  next_steps: string[];
  allowed_roots?: string[];
  mcp_url?: string;
  /** Where the owner password lives; it is never printed here, so it stays out of tool logs. */
  owner_password_file?: string;
}

function printInitResult(result: InitResult, authPath: string, unavailable: string[], json: boolean): void {
  const chatGpt = usesChatGpt(result.usage);

  if (json) {
    const report: InitReport = {
      status: "configured",
      config_path: result.configPath,
      providers: result.providers,
      unavailable_providers: unavailable,
      next_steps: initNextSteps(result),
    };

    if (chatGpt) {
      report.allowed_roots = result.allowedRoots;
      report.mcp_url = `${result.publicBaseUrl}/mcp`;
      report.owner_password_file = authPath;
    }

    console.log(JSON.stringify(report, null, 2));

    return;
  }

  console.log([
    `DevSpace is configured at ${result.configPath}`,
    `Subagents: ${result.providers.join(", ")}`,
    ...unavailable.map((provider) => `Warning: ${provider} is not available yet.`),
    ...(chatGpt ? [
      `Project folders: ${result.allowedRoots!.join(", ")}`,
      `ChatGPT connection URL: ${result.publicBaseUrl}/mcp`,
      `Owner password: stored in ${authPath}. You enter it when ChatGPT asks to approve DevSpace access.`,
    ] : []),
    ...initNextSteps(result),
  ].join("\n"));
}

function printInteractiveInitResult(result: InitResult): void {
  const lines = [
    ...(result.allowedRoots ? [`Project folders: ${result.allowedRoots.join(", ")}`] : []),
    `Subagents: ${result.providers.join(", ")}`,
    ...(result.publicBaseUrl ? [`ChatGPT connection URL: ${result.publicBaseUrl}/mcp`] : []),
  ];

  prompts.note(lines.join("\n"), "DevSpace is ready");

  if (usesChatGpt(result.usage)) {
    prompts.note(
      [
        `Owner password: ${result.ownerToken}`,
        "Use this when ChatGPT asks you to approve DevSpace access.",
      ].join("\n"),
      "Owner password",
    );
  }

  if (usesCodingAgents(result.usage)) {
    prompts.note(
      [
        SUBAGENT_SKILL_INSTALL_COMMAND,
        "",
        "The Skills CLI will let you choose which Coding Agents receive it.",
      ].join("\n"),
      "Install the Subagents skill",
    );
  }

  const nextSteps = [
    usesChatGpt(result.usage) ? "Run `devspace serve`, then connect ChatGPT." : undefined,
    usesCodingAgents(result.usage) ? "Run the skill command above before delegating from your Coding Agents." : undefined,
  ].filter(Boolean).join(" ");

  prompts.outro(nextSteps);
}

async function serve(): Promise<void> {
  // A distinct name, so host OOM or kill policies that match `node` do not pick the server.
  process.title = "devspace-serve";
  const config = loadConfig();
  await runStartupWorktreeCleanup(config);
  const { startDevspaceServer } = await import("./server.js");
  const { BASH_TOOL_DEFAULT_TIMEOUT_SECONDS, BASH_TOOL_MAX_TIMEOUT_SECONDS } = await import("./tool-surfaces/claude.js");

  await startDevspaceServer(config, {
    bashDefaultTimeoutSeconds: BASH_TOOL_DEFAULT_TIMEOUT_SECONDS,
    bashMaxTimeoutSeconds: BASH_TOOL_MAX_TIMEOUT_SECONDS,
  });
}

async function runStartupWorktreeCleanup(config: ServerConfig): Promise<void> {
  try {
    const cleanup = await pruneStaleManagedWorktrees(config);

    if (cleanup.isErr()) {
      logEvent(config.logging, "warn", "managed_worktree_cleanup_failed", {
        error: cleanup.error.message,
        operation: cleanup.error.operation,
      });

      return;
    }

    const result = cleanup.value;
    const preserved = result.removed.filter((entry) => entry.recoveryRef).length;

    if (result.removed.length > 0 || result.missing.length > 0 || result.skipped.length > 0) {
      logEvent(config.logging, "info", "managed_worktree_cleanup", {
        removed: result.removed.length,
        recoveryRefs: preserved,
        missingSessions: result.missing.length,
        skippedUntracked: result.skipped.length,
      });
    }

    for (const failure of result.failed) {
      logEvent(config.logging, "warn", "managed_worktree_cleanup_failed", {
        workspaceId: failure.workspaceId,
        error: failure.error.message,
        operation: failure.error.operation,
      });
    }
  } catch (error) {
    logEvent(config.logging, "warn", "managed_worktree_cleanup_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runDoctor(): Promise<void> {
  const files = loadDevspaceFiles();
  console.log(`Config dir: ${files.dir}`);
  console.log(`Config file: ${files.configExists ? files.configPath : "missing"}`);
  console.log(`Auth file: ${files.authExists ? files.authPath : "missing"}`);
  console.log(`Node: ${process.version} (${nodeVersionStatus()})`);
  console.log(`Platform: ${process.platform} ${process.arch}`);
  console.log(`Git: ${checkGitAvailable()}`);
  console.log(`Bash shell: ${checkBashShell()}`);
  console.log(`SQLite: ${await checkSqlite()}`);

  try {
    const config = loadConfig();
    console.log(`Local MCP URL: http://${config.host}:${config.port}/mcp`);
    console.log(`Public MCP URL: ${new URL("/mcp", config.publicBaseUrl).toString()}`);
    console.log(`Allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`Allowed hosts: ${config.allowedHosts.join(", ")}`);

    const providers = buildLocalAgentProviderStatuses(
      config.subagents,
      getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
    );

    console.log(`Subagents: ${config.subagents.enabled ? "enabled" : "disabled"}`);
    console.log(`Subagent providers: ${formatLocalAgentProviderStatusSummary(providers)}`);
  } catch (error) {
    console.log(`Config status: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function runConfigCommand(args: string[]): void {
  const [subcommand, key, ...rest] = args;
  const files = loadDevspaceFiles();

  if (!subcommand || subcommand === "get") {
    console.log(JSON.stringify(files.config, null, 2));

    return;
  }

  if (subcommand !== "set") {
    throw new Error(`Unknown config command: ${subcommand}`);
  }

  if (key !== "publicBaseUrl") {
    throw new Error("Only `devspace config set publicBaseUrl <url|null>` is supported right now.");
  }

  const value = rest.join(" ").trim();

  if (!value) {
    throw new Error("Missing publicBaseUrl value.");
  }

  setDevspaceConfigValue(
    ["server", "publicBaseUrl"],
    normalizeOptionalPublicBaseUrl(value),
  );
  console.log(`Updated ${files.configPath}`);
  console.log("Restart `devspace serve` to apply this change to a running server.");
}

async function runWorktreesCommand(args: string[]): Promise<void> {
  const [subcommand, ...extra] = args;

  if (subcommand !== "prune" || extra.length > 0) {
    throw new Error("Usage: devspace worktrees prune");
  }

  const cleanup = await pruneStaleManagedWorktrees(loadConfig());

  if (cleanup.isErr()) {
    console.warn(`Failed to prune managed worktrees: ${cleanup.error.message}`);
    process.exitCode = 1;

    return;
  }

  const result = cleanup.value;
  const preserved = result.removed.filter((entry) => entry.recoveryRef).length;
  console.log(`Pruned ${result.removed.length} stale managed worktree${result.removed.length === 1 ? "" : "s"}.`);

  if (preserved > 0) console.log(`Preserved ${preserved} recovery ref${preserved === 1 ? "" : "s"}.`);

  if (result.missing.length > 0) {
    console.log(`Cleared ${result.missing.length} missing worktree session${result.missing.length === 1 ? "" : "s"}.`);
  }

  if (result.skipped.length > 0) {
    console.log(`Skipped ${result.skipped.length} worktree${result.skipped.length === 1 ? "" : "s"} with untracked files.`);
  }

  for (const failure of result.failed) {
    console.warn(`Failed to prune ${failure.workspaceId}: ${failure.error.message}`);
  }

  if (result.failed.length > 0) process.exitCode = 1;
}

function printHelp(): void {
  console.log(
    [
      "DevSpace",
      "",
      "Usage:",
      "  devspace                 Run first-time setup if needed, then start the server",
      "  devspace serve           Start the server",
      "  devspace init [--yes] [--providers <id,...>] [--public-url <url>] [--roots <path,...>] [--force] [--json]",
      "                           Create or update ~/.devspace/config.jsonc and auth.json",
      "  devspace doctor          Show config, runtime, and native dependency status",
      "  devspace config get      Print persisted config",
      "  devspace config set publicBaseUrl <url|null>",
      "  devspace worktrees prune Prune managed worktrees unused for 3 days",
      "  devspace show-changes <review-ref> [--json]",
      "  devspace agents targets [--json]  List usable subagent providers and profiles",
      "  devspace agents ls       List subagent sessions",
      "  devspace agents run <profile-or-provider> [options] [--worktree [--branch <name>]] <prompt>",
      "  devspace agents continue <id> [options] <prompt>",
      "  devspace agents show <id> [--json]",
      "  devspace agents wait <id>... [--timeout <seconds>] [--json]",
      "  devspace agents stop <id> [--json]",
      "  devspace agents events <id> [--turn <turn-id>] [--follow] [--json]",
      "  devspace agents skill [--install <claude-code|codex|cursor|opencode|agents> [--project]]",
      "  devspace agents daemon <status|stop [--force]|logs>",
      ...(workflowsEnabled() ? ["  devspace workflow <run|status|wait|calls|call|events|cancel|ls> [--json]"] : []),
      "  devspace -v, --version   Print the installed version",
      "",
      "For temporary tunnels:",
      "  devspace config set publicBaseUrl https://example.trycloudflare.com",
      "  devspace serve",
    ].join("\n"),
  );
}

async function runShowChanges(args: string[]): Promise<void> {
  const { args: commandArgs, json } = extractJsonOption(args);
  const [reviewRef, ...extra] = commandArgs;

  if (!reviewRef || extra.length > 0) {
    throw new Error("Usage: devspace show-changes <review-ref> [--json]");
  }

  const config = loadConfig();
  const scope = resolveCliWorkspaceContext(config.allowedRoots);
  const review = await readReviewRef(scope.workspaceRoot, reviewRef);

  if (json) {
    printJson(review);

    return;
  }

  console.log(review.patch || review.result);
}

function printVersion(): void {
  // SAFETY: The surrounding checks or construction already match this type.
  const packageJson = require("../package.json") as { version?: unknown };

  if (!isJsonString(packageJson.version)) {
    throw new Error("Unable to read DevSpace package version.");
  }

  console.log(packageJson.version);
}

function normalizeOptionalPublicBaseUrl(value: string): string | null {
  const trimmed = value.trim();

  if (!trimmed || trimmed === "null" || trimmed === "none") return null;

  return normalizePublicBaseUrl(trimmed);
}

type TextPromptOptions = Omit<Parameters<typeof prompts.text>[0], "validate"> & {
  defaultValue: string;
  validate?: (value: string | undefined) => string | Error | undefined;
};

async function textPrompt(options: TextPromptOptions): Promise<string> {
  const result = await prompts.text({
    ...options,
    validate: (value) => options.validate?.(value?.trim() ? value : options.defaultValue),
  });

  if (prompts.isCancel(result)) throw new SetupCancelledError();
  const value = String(result).trim();

  return value || options.defaultValue;
}

function validateRequiredPublicBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";

  if (!trimmed) return "Enter the public URL from your tunnel or reverse proxy.";

  const invalid = validatePublicBaseUrl(trimmed);

  if (invalid) return invalid;

  // Check the parsed path, since the query and fragment are dropped when the URL is saved.
  return new URL(trimmed).pathname.replace(/\/+$/, "").endsWith("/mcp")
    ? "Enter the base URL only, without /mcp."
    : undefined;
}

function validatePublicBaseUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);

    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? undefined
      : "Use an http or https URL.";
  } catch {
    return "Enter a valid URL, for example https://your-tunnel-host.example.com.";
  }
}

function assertSupportedNode(): void {
  if (satisfies(process.versions.node, SUPPORTED_NODE_RANGE)) return;

  throw new Error(
    [
      `DevSpace requires Node ${SUPPORTED_NODE_RANGE}.`,
      `Current Node: ${process.version}`,
      "",
      "Install Node 22 LTS or use a version manager such as nvm, fnm, or mise.",
    ].join("\n"),
  );
}

function nodeVersionStatus(): string {
  return satisfies(process.versions.node, SUPPORTED_NODE_RANGE)
    ? `supported ${SUPPORTED_NODE_RANGE}`
    : `unsupported, requires ${SUPPORTED_NODE_RANGE}`;
}

class SetupCancelledError extends Error {}

async function checkSqlite(): Promise<string> {
  try {
    const { openSqlite } = await import("./db/sqlite.js");
    const db = openSqlite(":memory:");
    // SAFETY: sqlite_version() always returns one text column.
    const { version } = db.prepare("select sqlite_version() as version").get() as { version: string };
    db.close();

    return `ok (node:sqlite ${version})`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function checkGitAvailable(): string {
  try {
    // SAFETY: The surrounding checks or construction already match this type.
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");

    return execFileSync("git", ["--version"], {
      encoding: "utf8",
      env: childProcessEnvironment(process.env),
    }).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return `unavailable (${message})`;
  }
}

function checkBashShell(): string {
  try {
    const { shell, args } = getShellConfig();

    return `${shell} ${args.join(" ")}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return `unavailable (${message})`;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
