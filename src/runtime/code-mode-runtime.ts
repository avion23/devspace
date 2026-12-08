import { CodeModeExecutions } from "../code-mode-executions.js";
import type { ServerConfig } from "../config.js";
import type { LocalAgentProviderStatus } from "../local-agent-catalog.js";
import type { ProcessSessionManager } from "../process-sessions.js";
import { AgentBridge } from "./agent-bridge.js";
import { CodeModeRegistry } from "./code-registry.js";
import { JobCoordinator } from "./job-coordinator.js";
import { QueryRunner } from "./query-runner.js";

/** Stateful Code Mode services shared by every tool surface of one server. */
export interface CodeModeServices {
  executions: CodeModeExecutions;
  queries: QueryRunner;
  jobs: JobCoordinator;
  agents: AgentBridge;
}

/** Everything one tool surface needs to expose Code Mode: the shared services plus its own tool registry. */
export interface CodeModeRuntime extends CodeModeServices {
  registry: CodeModeRegistry;
}

/**
 * Builds the Code Mode services from configuration: the single place where yield windows
 * are wired. Nothing here contacts the agent daemon; `AgentBridge` connects on first use.
 */
export function createCodeModeServices(
  config: ServerConfig,
  processes: ProcessSessionManager,
  resolveProviders: () => LocalAgentProviderStatus[],
): CodeModeServices {
  const { defaultExecYieldMs, defaultPollYieldMs, maxYieldMs, maxScriptMs, completedSessionTtlMs } = config.processes;

  const executions = new CodeModeExecutions(processes, {
    defaultExecYieldMs,
    defaultPollYieldMs,
    maxYieldMs,
    maxScriptMs,
    completedTtlMs: completedSessionTtlMs,
  });

  const agents = new AgentBridge({ config, resolveProviders });

  return {
    executions,
    agents,
    // A query cannot hand back a handle: its window is a hard deadline, not a yield. It therefore
    // defaults to the longest hold the operator allows rather than to the (possibly tiny) exec yield.
    queries: new QueryRunner({ defaultYieldMs: maxYieldMs, maxYieldMs }),
    jobs: new JobCoordinator({
      executions,
      processes,
      agents,
      defaultWaitYieldMs: defaultPollYieldMs,
      maxWaitYieldMs: maxYieldMs,
    }),
  };
}

/** Pairs the shared services with a fresh, empty tool registry for one tool surface. */
export function createCodeModeRuntime(services: CodeModeServices): CodeModeRuntime {
  return { ...services, registry: new CodeModeRegistry() };
}
