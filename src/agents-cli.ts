import { optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import type { Result as BetterResult } from "better-result";
import {
  AGENT_SKILL_INSTALL_TARGETS,
  installAgentsSkill,
  renderAgentsSkill,
} from "./agents-skill.js";
import { loadAgentConfig, type AgentConfig } from "./config.js";
import { resolveCliWorkspaceContext } from "./cli-workspace.js";
import { getLocalAgentProviderAvailabilitySnapshot } from "./local-agent-availability.js";
import {
  buildLocalAgentCatalog,
  buildLocalAgentProviderStatuses,
} from "./local-agent-catalog.js";
import { loadLocalAgentProfiles } from "./local-agent-profiles.js";
import {
  parseAgentWaitTimeout,
  parseLocalAgentContinueArgs,
  parseLocalAgentRunArgs,
} from "./local-agent-targets.js";
import { createLocalAgentClient } from "./local-agent-client.js";
import { toAgentErrorPayload, type LocalAgentError } from "./local-agent-errors.js";
import {
  agentObservationExitCode,
  formatAgentCommandError,
  formatAgentObservation,
  formatAgentTurnEvent,
  formatAgentReceipt,
  formatAgentSummary,
  formatAgentModels,
  formatAgentTargetCatalog,
  type AgentModelsOutput,
  presentAgentObservation,
  presentAgentReceipt,
  presentAgentSummary,
  presentAgentTargetCatalog,
} from "./local-agent-presentation.js";
import { isManagedWorkflowWorkspace } from "./workflow-workspaces.js";

export function extractJsonOption(args: string[]) {
  const commandArgs: string[] = [];
  let json = false;
  let optionsEnded = false;

  for (const argument of args) {
    if (!optionsEnded && argument === "--") {
      optionsEnded = true;
      commandArgs.push(argument);
      continue;
    }

    if (!optionsEnded && argument === "--json") {
      json = true;
      continue;
    }

    commandArgs.push(argument);
  }

  return { args: commandArgs, json };
}

export function printJson(value: WireInput): void {
  console.log(JSON.stringify(value));
}

export async function runAgentsCommand(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  // Agents call `--help` on every subcommand; answer with the usage instead of a parse error.
  const terminator = rest.indexOf("--");
  const optionArgs = terminator === -1 ? rest : rest.slice(0, terminator);

  if (subcommand !== undefined && optionArgs.some((arg) => arg === "--help" || arg === "-h")) {
    printAgentsHelp();

    return;
  }

  const { args: commandArgs, json } = extractJsonOption(rest);

  switch (subcommand) {
    case "ls":
    case "list":
      await runAgentWorkflowCommand(json, () => runAgentsList(commandArgs, json));

      return;
    case "run":
      await runAgentWorkflowCommand(json, () => runAgentsRun(commandArgs, json));

      return;
    case "continue":
      await runAgentWorkflowCommand(json, () => runAgentsContinue(commandArgs, json));

      return;
    case "show":
      await runAgentWorkflowCommand(json, () => runAgentsShow(commandArgs, json));

      return;
    case "wait":
      await runAgentWorkflowCommand(json, () => runAgentsWait(commandArgs, json));

      return;
    case "stop":
      await runAgentWorkflowCommand(json, () => runAgentsStop(commandArgs, json));

      return;
    case "events":
      await runAgentWorkflowCommand(json, () => runAgentsEvents(commandArgs, json));

      return;
    case "targets":
      await runAgentWorkflowCommand(json, () => runAgentsTargets(commandArgs, json));

      return;
    case "models":
      await runAgentWorkflowCommand(json, () => runAgentsModels(commandArgs, json));

      return;
    case "daemon":
      await runAgentsDaemon(commandArgs, json);

      return;
    case "skill":
      await runAgentWorkflowCommand(json, async () => runAgentsSkill(commandArgs));

      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      printAgentsHelp();

      return;
    default:
      writeAgentWorkflowError(`Unknown agents command: ${subcommand}`, json);
  }
}

function resolveAgentCliWorkspaceContext(config: AgentConfig) {
  return resolveCliWorkspaceContext(
    config.allowedRoots,
    process.env,
    process.cwd(),
    (root, id) => isManagedWorkflowWorkspace(config, root, id),
  );
}

async function runAgentsTargets(args: string[], json: boolean): Promise<void> {
  if (args.length > 0) throw new Error("Usage: devspace agents targets [--json]");
  const config = loadAgentConfig();
  const scope = resolveAgentCliWorkspaceContext(config);
  const profiles = await loadLocalAgentProfiles(config, scope.workspaceRoot);

  const providers = buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const catalog = buildLocalAgentCatalog(config.subagents, profiles, providers);
  const output = presentAgentTargetCatalog(catalog);

  if (json) printJson(output);
  else printAgentXml(formatAgentTargetCatalog(output));
}

async function runAgentsModels(args: string[], json: boolean): Promise<void> {
  if (args.length > 1) throw new Error("Usage: devspace agents models [provider] [--json]");
  const [name] = args;
  const config = loadAgentConfig();
  const { workspaceRoot } = resolveAgentCliWorkspaceContext(config);
  const { createLocalAgentDrivers, createLocalAgentProviderRegistry } = await import("./local-agent-adapters.js");
  const { providerErrorDetail } = await import("./local-agent-events.js");
  const { defaultDriverForProviderId } = await import("./local-agent-provider.js");
  const drivers = createLocalAgentDrivers({ subagents: config.subagents });

  const selected = name
    ? drivers.filter((driver) => driver.providerInstanceId === name)
    : drivers.filter((driver) => config.subagents.providers.some((provider) => provider.id === driver.providerInstanceId && provider.enabled));

  const builtInDriver = name && selected.length === 0 ? defaultDriverForProviderId(name) : undefined;

  if (name && builtInDriver) {
    selected.push(createLocalAgentProviderRegistry().create({ id: name, driver: builtInDriver, enabled: true }, undefined, process.env));
  }

  if (name && selected.length === 0) throw new Error(`Unknown subagent provider: ${name}.`);

  const detail = (error: Parameters<typeof providerErrorDetail>[0]) => {
    const text = providerErrorDetail(error);

    return text ? { detail: text } : undefined;
  };

  const results: AgentModelsOutput[] = await Promise.all(selected.map(async (driver) => {
    const models = await driver.listModels!(workspaceRoot);

    return models.isOk()
      ? { provider: driver.providerInstanceId, models: models.value }
      : {
          provider: driver.providerInstanceId,
          error: {
            code: models.error.code,
            message: models.error.message,
            ...optionalFields(detail(models.error)),
          },
        };
  }));

  if (json) printJson(results);
  else printAgentXml(formatAgentModels(results));
}

async function runAgentsList(args: string[], json: boolean): Promise<void> {
  if (args.length > 0) throw new Error("Usage: devspace agents ls [--json]");
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const result = await client.list(resolveAgentCliWorkspaceContext(config));
  const agents = presentAgentWorkflowResult(result, json);

  if (!agents) return;

  const summaries = agents.map(presentAgentSummary);

  if (json) {
    printJson(summaries);

    return;
  }

  printAgentXml(summaries.map(formatAgentSummary).join("\n"));
}

async function runAgentsRun(args: string[], json: boolean): Promise<void> {
  const parsed = parseLocalAgentRunArgs(args);
  const config = loadAgentConfig();
  const scope = resolveAgentCliWorkspaceContext(config);
  const client = createLocalAgentClient(config);

  const result = await client.start({
    agentId: parsed.requestId,
    target: parsed.target,
    prompt: parsed.prompt,
    workspaceRoot: scope.workspaceRoot,
    workspaceId: scope.workspaceId,
    model: parsed.model,
    effort: parsed.effort,
    writeMode: parsed.writeMode,
    worktree: parsed.worktree,
  });

  const record = presentAgentWorkflowResult(result, json);

  if (!record) return;

  if (parsed.wait) {
    await waitForStartedAgent(client, record.id, scope, parsed.timeoutMs, json);

    return;
  }

  const receipt = presentAgentReceipt(record);

  if (json) {
    printJson(receipt);

    return;
  }

  printAgentXml(formatAgentReceipt(receipt));
}

async function runAgentsContinue(args: string[], json: boolean): Promise<void> {
  const parsed = parseLocalAgentContinueArgs(args);
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);

  const result = await client.continue(parsed.agentId, parsed.prompt, {
    model: parsed.model,
    effort: parsed.effort,
    writeMode: parsed.writeMode,
  }, scope);

  const record = presentAgentWorkflowResult(result, json);

  if (!record) return;

  if (parsed.wait) {
    await waitForStartedAgent(client, record.id, scope, parsed.timeoutMs, json);

    return;
  }

  const receipt = presentAgentReceipt(record);

  if (json) {
    printJson(receipt);

    return;
  }

  printAgentXml(formatAgentReceipt(receipt));
}

async function runAgentsShow(args: string[], json: boolean): Promise<void> {
  const [id, ...extra] = args;

  if (!id || extra.length > 0) throw new Error("Usage: devspace agents show <id> [--json]");

  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  const initial = await client.get(id, scope);
  const record = presentAgentWorkflowResult(initial, json);

  if (!record) return;

  const observation = presentAgentObservation(record);

  if (json) printJson(observation);
  else printAgentXml(formatAgentObservation(observation));
}

async function runAgentsWait(args: string[], json: boolean): Promise<void> {
  const { ids, timeoutMs } = parseAgentsWaitArgs(args);
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  const results = presentAgentWorkflowResult(await client.wait(ids, scope, timeoutMs), json);

  if (!results) return;

  if (json) printJson(results);
  else printAgentXml(results.map(formatAgentObservation).join("\n"));
  process.exitCode = agentObservationExitCode(results);
}

async function waitForStartedAgent(
  client: ReturnType<typeof createLocalAgentClient>,
  id: string,
  scope: ReturnType<typeof resolveAgentCliWorkspaceContext>,
  timeoutMs: number | undefined,
  json: boolean,
): Promise<void> {
  const results = presentAgentWorkflowResult(await client.wait([id], scope, timeoutMs), json);
  const observation = results?.[0];

  if (!observation) return;

  if (json) printJson(observation);
  else printAgentXml(formatAgentObservation(observation));
  process.exitCode = agentObservationExitCode([observation]);
}

async function runAgentsStop(args: string[], json: boolean): Promise<void> {
  const [id, ...extra] = args;

  if (!id || extra.length > 0) throw new Error("Usage: devspace agents stop <id> [--json]");
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  const record = presentAgentWorkflowResult(await client.stopAgent(id, scope), json);

  if (!record) return;
  const observation = presentAgentObservation(record);

  if (json) printJson(observation);
  else printAgentXml(formatAgentObservation(observation));
}

const AGENT_EVENTS_FOLLOW_POLL_MS = 500;

async function runAgentsEvents(args: string[], json: boolean): Promise<void> {
  const parsed = parseAgentsEventsArgs(args);
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  let turnId = parsed.turnId;
  let afterSeq = 0;

  for (;;) {
    const page = presentAgentWorkflowResult(await client.events(parsed.id, scope, { turnId, afterSeq }), json);

    if (!page) return;

    if (json && !parsed.follow) {
      printJson(page);

      return;
    }

    let completed = false;

    for (const event of page.events) {
      if (json) printJson(event);
      else printAgentXml(formatAgentTurnEvent(event));
      afterSeq = event.seq;
      completed ||= event.type === "turn_completed";
    }

    if (!parsed.follow || completed || page.status !== "running") return;
    turnId = page.turnId;
    await new Promise<void>((resolve) => setTimeout(resolve, AGENT_EVENTS_FOLLOW_POLL_MS));
  }
}

interface AgentsEventsArgs {
  id: string;
  follow: boolean;
  turnId?: string;
}

function parseAgentsEventsArgs(args: string[]): AgentsEventsArgs {
  const usage = "Usage: devspace agents events <id> [--turn <turn-id>] [--follow] [--json]";
  const positional: string[] = [];
  let turnId: string | undefined;
  let follow = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;

    if (argument === "--follow" || argument === "-f") {
      follow = true;
    } else if (argument === "--turn") {
      turnId = args[index + 1];
      index += 1;

      if (!turnId) throw new Error(usage);
    } else if (argument.startsWith("--turn=")) {
      turnId = argument.slice("--turn=".length) || undefined;

      if (!turnId) throw new Error(usage);
    } else if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}.`);
    } else {
      positional.push(argument);
    }
  }

  if (positional.length !== 1) throw new Error(usage);

  return { id: positional[0]!, follow, ...optionalFields(turnId ? { turnId } : undefined) };
}

interface AgentsWaitArgs {
  ids: string[];
  timeoutMs?: number;
}

function parseAgentsWaitArgs(args: string[]): AgentsWaitArgs {
  const ids: string[] = [];
  let timeoutMs: number | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;

    if (argument === "--timeout") {
      timeoutMs = parseAgentWaitTimeout(args[index + 1]);
      index += 1;
      continue;
    }

    if (argument.startsWith("--timeout=")) {
      timeoutMs = parseAgentWaitTimeout(argument.slice("--timeout=".length));
      continue;
    }

    if (argument.startsWith("-")) throw new Error(`Unknown option: ${argument}.`);
    ids.push(argument);
  }

  if (ids.length === 0) {
    throw new Error("Usage: devspace agents wait <id>... [--timeout <seconds>] [--json]");
  }

  return { ids, ...optionalFields(timeoutMs === undefined ? undefined : { timeoutMs }) };
}

function runAgentsSkill(args: string[]): void {
  const usage = `Usage: devspace agents skill [--install <${AGENT_SKILL_INSTALL_TARGETS.join("|")}> [--project]]`;
  let target: string | undefined;
  let project = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;

    if (argument === "--project") project = true;
    else if (argument === "--install") target = args[++index];
    else if (argument.startsWith("--install=")) target = argument.slice("--install=".length);
    else throw new Error(usage);
  }

  if (target === undefined) {
    if (project) throw new Error(usage);
    process.stdout.write(renderAgentsSkill());

    return;
  }

  const installTarget = AGENT_SKILL_INSTALL_TARGETS.find((candidate) => candidate === target);

  if (!installTarget) throw new Error(usage);
  console.log(`Installed ${installAgentsSkill(installTarget, { project })}`);
}

async function runAgentsDaemon(args: string[], json: boolean): Promise<void> {
  const [subcommand, ...rest] = args;
  const force = subcommand === "stop" && rest.includes("--force");
  const extra = rest.filter((argument) => !(force && argument === "--force"));

  if (extra.length > 0) throw new Error("Usage: devspace agents daemon <status|stop [--force]|logs> [--json]");
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);

  switch (subcommand) {
    case "status": {
      const status = presentAgentResult(await client.status(), json);

      if (!status) return;
      printJson(status);

      return;
    }

    case "stop": {
      const status = presentAgentResult(await client.stop(force), json);

      if (!status) return;

      if (json) printJson(status);
      else console.log("Local agent daemon stop requested.");

      return;
    }

    case "logs": {
      const logs = presentAgentResult(await client.logs(), json);

      if (logs === undefined) return;

      if (json) printJson({ logs });
      else console.log(logs || "No local agent daemon logs found.");

      return;
    }

    default:
      throw new Error("Usage: devspace agents daemon <status|stop [--force]|logs>");
  }
}

function presentAgentResult<T, E extends LocalAgentError>(
  result: BetterResult<T, E>,
  json: boolean,
): T | undefined {
  if (result.isOk()) return result.value;

  if (json) {
    printJson({ error: toAgentErrorPayload(result.error) });
    process.exitCode = 1;

    return undefined;
  }

  throw new Error(result.error.message);
}

function presentAgentWorkflowResult<T, E extends LocalAgentError>(
  result: BetterResult<T, E>,
  json: boolean,
): T | undefined {
  if (result.isOk()) return result.value;
  const error = toAgentErrorPayload(result.error);

  if (json) printJson({ error });
  else console.error(formatAgentCommandError(error));
  process.exitCode = 1;

  return undefined;
}

async function runAgentWorkflowCommand(json: boolean, command: () => Promise<void>): Promise<void> {
  try {
    await command();
  } catch (error) {
    writeAgentWorkflowError(error instanceof Error ? error.message : String(error), json);
  }
}

function writeAgentWorkflowError(message: string, json: boolean): void {
  const error = { code: "AGENT_COMMAND_ERROR", message, retryable: false };

  if (json) printJson({ error });
  else console.error(formatAgentCommandError(error));
  process.exitCode = 1;
}

function printAgentXml(fragment: string): void {
  if (fragment) console.log(fragment);
}

function printAgentsHelp(): void {
  console.log(
    [
      "DevSpace agents",
      "",
      "Usage:",
      "  devspace agents ls [--json]",
      "  devspace agents run <profile-or-provider> [options] [--worktree [--branch <name>]] [--json] <prompt>",
      "  devspace agents continue <id> [options] [--json] <prompt>",
      "  devspace agents show <id> [--json]",
      "  devspace agents wait <id>... [--timeout <seconds>] [--json]",
      "  devspace agents stop <id> [--json]",
      "  devspace agents events <id> [--turn <turn-id>] [--follow] [--json]",
      "  devspace agents targets [--json]",
      "  devspace agents models [provider] [--json]",
      "  devspace agents skill [--install <claude-code|codex|cursor|opencode|agents> [--project]]",
      "  devspace agents daemon <status|stop [--force]|logs> [--json]",
      "",
      "Options for run and continue:",
      "  --model <model>  --effort <level>",
      "  --write-mode <read_only|allowed|full_access>   default: allowed",
      "  --wait [--timeout <seconds>]                   exit 0 completed, 2 failed, 3 stopped, 4 timed out",
      "  --request-id <key>                             run only: a retry with the same key returns the same agent",
    ].join("\n"),
  );
}
