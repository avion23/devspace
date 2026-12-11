# Fork deltas vs upstream `@waishnav/devspace` 1.1.1

This file describes what this fork currently changes relative to upstream
`Waishnav/devspace` `v1.1.1` (`package.json` version `1.1.0`), not how each
change was applied over time; `git log` has that history (this fork's tags
are `v1.1.0-rN`). The TypeScript in
`src/` is the source of truth; `dist/` is build output (`npm run build`, also
run by the `prepare` script on `npm ci`, before `npm pack`, and on install
from a git tag) and is not committed.

## Build, release, and tests

Owner files: `package.json`, `scripts/`, `.github/`

- npm instead of pnpm: no `packageManager` field, `build` runs through
  `npm run`, `prepare` builds `dist/`. `package-lock.json` replaces
  `pnpm-lock.yaml`/`pnpm-workspace.yaml`; it pins the versions upstream's
  pnpm lock resolved, and ships in the package. `overrides.effect` pins
  `4.0.0-rc.112` (the version pnpm resolved), without which npm's root
  install fails with ERESOLVE (drizzle-orm's optional peer `effect>=4.0.0`).
- `src/fork-revision.ts` holds the fork revision (`1.1.0-r31` currently;
  `devspace agents daemon status` reports `<package version>-<FORK_REVISION>`):
  - `r29` introduces the layered CQRS dual-plane Code Mode architecture
    (`open_workspace`, `query`, `execute`, `wait`, `cancel`, `show_changes`).
  - `r30` adds `QueryRunner` `AdmissionGate` bounds, `AbortSignal` propagation,
    introspectable `FsmSnapshot` laws, live log fixes (workflows unavailable in
    `job_list`, synchronous `cancel` settling on `proc_<session_id>`, Code Mode
    `job_id` steering, `planeToolLogger` with single-pass argument redaction,
    and missing out-of-root worktree DB row cleanup).
  - `r31` hardens Code Mode runtime and operations from live multi-host logs:
    cached QuickJS WASM runtime (`src/runtime/quickjs-wasm.ts`), structured
    concurrency draining (`QUERY_DRAIN_GRACE_MS = 250`) and debug-leveled aborted
    siblings in `QueryRunner`, 240-char single-line error bounding in `logToolCall`,
    NUL-byte command rejection without secret echoing in `ProcessSessionManager`,
    actionable key-only `CodeModeRegistry` schema errors, default `HEAD` for
    `git_read({ op: "show" })`, non-error EOF pagination in `read`, accurate
    `"outside the workspace root"` errors, faster parallel `open_workspace` context
    discovery, nested-worktree `--git-common-dir` cleanup fallback, and `debug`
    logging for unknown-path invalid-Host `403` scanner traffic.
- `r25` builds on `r24` with Migration 19 (`oauth-client-secret-prefix`),
  which upgrades legacy `r23` unprefixed 43-char base64url SHA-256
  `client_secret` digests in-place to `sha256:<digest>` without re-hashing.
- `r24` builds on `r23` with the security and maintainability
  overhaul: shared confinement and safe filesystem/env helpers (`src/security.ts`),
  shared MCP tool-surface and agent CLI helpers (`src/mcp-surface.ts`,
  `src/agents-cli.ts`), `AsyncLocalStorage` `requestId` and `clientId` request
  correlation (`src/logger.ts`), `oauth.refreshTokenGraceSeconds` defaulting to
  `30`, `src/git.ts` timed-out subprocess error parsing (`code: null`), and
  cross-platform `scripts/{release.sh,deploy.sh,smoke.mjs}` supporting both
  Linux `systemd` and macOS `launchd` (`com.avion.devspace`).
- `scripts/release.sh rN` cuts a release from a clean `main` equal to
  `origin/main`: bumps the revision in `src/fork-revision.ts` (and any
  `<version>-<revision>` string in `README.md` and this file), runs `npm ci`,
  `npm test` and `scripts/smoke.mjs` against a packed install, commits, tags
  `v<version>-rN`, pushes, and runs `scripts/deploy.sh`.
- `scripts/deploy.sh <tag>` clones the tag, builds and packs it, installs the
  tarball globally, restarts `devspace.service`, and checks local and public
  `/healthz` (200) and an unauthenticated `GET /mcp` (401). Revert: run it
  with the previous tag.
- `scripts/smoke.mjs [package-dir]` starts `serve` on a free port with a
  temporary HOME and config dir and checks OAuth discovery and `iss`, CQRS tool
  registration (`open_workspace`, `query`, `execute`, `wait`, `cancel`,
  `show_changes`) with `readOnlyHint: true` on `query` and `wait`, disjoint
  dual-plane signatures from `open_workspace`, failed `open_workspace`
  logging, batched `query` reads, a 1 MB write via `execute`, Code Mode
  `bash` synchronous completion, `execute` yield + `wait`, the bash deadline,
  bounded output with the full log kept, the process title, and that SIGTERM
  finishes an in-flight call, refuses new connections and exits 0.
- `npm test` runs `behavior-tests/*.test.mjs` (fork deltas, against `dist/`)
  and then upstream's `src/**/*.test.ts`. CI (`.github/workflows/test.yml`,
  Node 22 and 24) runs `npm ci`, typecheck, `npm test` and the smoke script;
  upstream's pnpm CI, installer and release workflows are removed.
- Upstream tests edited for intentional fork behavior: the claude surface's
  tool list includes `exec_command`/`write_stdin`; the default `trustProxy`
  and `ui.enabled` assertions; the Codex app-server test fixture injects an
  `ok` sandbox probe so it does not depend on the host's user namespaces.

## HTTP edge

Owner files: `src/server.ts`, `src/logger.ts`

- The MCP app is built locally (`createMcpApp`) with the SDK's Host
  validation middleware and `express.json({ limit: "16mb" })` instead of
  `createMcpExpressApp`, whose `express.json()` keeps body-parser's 100 KB
  default and answered large tool calls (file writes, edits, long stdin)
  with 413 PayloadTooLargeError. A disallowed Host is still answered 403
  before the body is read; bodies over 16 MB still get 413.
- The 16 MiB JSON parser is selected only after the OAuth provider verifies
  the MCP bearer token. Other JSON requests use a 64 KiB parser, with an
  early Content-Length rejection; parser failures are returned as small JSON
  errors and never expose Express stacks or paths. Responses disable
  `x-powered-by` and carry the common content-type, referrer, framing, and
  CSP headers. `/mcp/` gets the same verified parser as `/mcp`. Errors
  keep a middleware's own 4xx status (a missing static asset is 404, an
  undecodable path 400) behind the same generic JSON labels.
- Request logs retain only the Referer origin; client-controlled RPC IDs and
  methods are logged only as bounded strings or finite numbers. Workspace
  pages are not mounted unless `ui.enabled` is true.

## CQRS Code Mode architecture

Owner files: `src/core/`, `src/read-plane/`, `src/write-plane/`, `src/runtime/`, `src/mcp/cqrs-tools.ts`, `src/fsm.ts`, `src/eternal-laws.test.ts`

- Disjoint dual-plane MCP surface (`open_workspace`, read-only `query`,
  `execute`, read-only `wait`, `cancel`, `show_changes`): `query` runs
  `readOnlyHint: true` primitives (`read`, `list`, `search`, `git_read`,
  `job_list`, `job_status`, `job_log`, and when subagents are enabled,
  `agent_targets`, `agent_list`, `agent_show`, `agent_events`), while `execute`
  adds mutating workspace, process, subagent, and workflow tools (`write`,
  `edit`/`apply_patch`, `bash`/`exec_command`/`write_stdin`, `agent_run`,
  `agent_continue`, `agent_stop`, `workflow_run`, `workflow_cancel`), with
  `AgentBridge` initialized lazily on demand.
- Bounded concurrency & cancellation: `AdmissionGate` bounds `QueryRunner` to
  `MAX_RUNNING_QUERIES = 8` concurrent sandboxes and `MAX_QUEUED_QUERIES = 32`
  queued callers under a shared deadline; `AbortSignal` propagates across
  `query`, `execute` (yield wait), `wait`, `list`, `search`, `git_read`, `git()`,
  and `CodeModeExecutions.start()`.
- Introspectable FSMs & executable eternal laws: `src/fsm.ts` provides frozen
  `FsmSnapshot` history (`fsmStart`, `fsmStep`, `fsmStepOrStay`, `fsmReplay`)
  and unified `stopCause` states across `CodeModeExecutions` and
  `ProcessSessionManager`. `src/eternal-laws.test.ts` enforces the one-way
  layer DAG (`core` -> `runtime` | `read-plane` | `write-plane` -> `mcp`) and
  FSM/domain invariants against real modules.
- `JobCoordinator` lifecycle fixes: `job_list({ include_agents: true })`
  treats `AgentBridgeError` with `WORKFLOWS_UNAVAILABLE` from `listWorkflows`
  as `[]` while propagating all other errors; `cancel` on `proc_<session_id>`
  waits via `waitOwned` up to `PROCESS_CANCEL_SETTLE_MS`
  (`Math.min(STOP_ESCALATION_MS + 500, 5_000)` ms) so cancelled processes
  settle to `status: "cancelled", running: false`.
- Code Mode process responses (`inCodeMode` only): yielding `bash`,
  `exec_command`, and `write_stdin` return `job_id: "proc_<session_id>"` and
  steer running calls toward `wait` and `tools.job_log` instead of
  `write_stdin` or `sleep` loops inside `execute` (direct-mode surfaces are
  unchanged).
- Schema rejection & inner-plane logging: `InvalidToolInputObserver` in
  `src/mcp-modern-server.ts` logs rejected MCP tool inputs (field paths and
  messages only, never values); `planeToolLogger` in
  `src/tool-surfaces/shared.ts` logs every inner read-plane and write-plane
  call with safe metadata only (`path`, `op`, `id`, `target`), redacting all
  other argument strings (including JSON-escaped values and word-boundary-safe
  short `<8`-char tokens) in a single pass across both the inner log and the
  enclosing `query`/`execute` error log.

## Read

Owner files: `src/pi-tools.ts`, `src/workspaces.ts`

- Text reads stream the requested `offset`/`limit` range (same line and byte
  caps and continuation hints as the dependency's read tool) instead of
  loading the whole file, so files larger than a V8 string can be read in
  ranges. Only images keep a 5 MiB cap; non-regular files are rejected.
- The image/text split uses a local signature sniff (JPEG, PNG/APNG, GIF,
  WEBP, BMP) because the dependency does not export its mime helper.
- `read` also accepts the exact file `~/.claude/CLAUDE.md` (the operator's
  global Claude instructions) from every workspace: not its directory, not
  siblings, and not a symlink that redirects it elsewhere. Write tools stay
  workspace-confined.
- Edit stats count only unified-patch hunk lines, so changed content lines
  that start with `++`/`--` are not mistaken for file headers.

## Processes, Code Mode, and bash

Owner files: `src/process-sessions.ts`, `src/runtime/code-mode-executions.ts`, `src/tool-surfaces/`, `src/mcp-surface.ts`

- Code Mode (`tools.codeMode`, default `true`; `DEVSPACE_EXPERIMENTAL_CODE_MODE=0|1`
  overrides config) is enabled by default and preserves each host's detected
  tool surface (`claude` vs `codex`) instead of forcing Codex tools onto all
  clients.
- Inside Code Mode (`ProcessOwner` scope), omitted `yield_time_ms` runs
  `tools.bash`, `tools.exec_command`, and poll-mode `tools.write_stdin`
  synchronously until exit (up to the command's `timeout` / 60-minute script
  cap) while the outer CQRS `query`/`execute`/`wait` boundary enforces the
  HTTP yield window cleanly.
- `write_stdin` polls (`!interactionRequested`) always honor their wait window
  while the session is active, fixing the `!session.buffer.hasOutput()` bug
  that returned in `<1 ms` whenever background output was buffered.
- Direct-surface `bash` now accepts optional `yield_time_ms` alongside
  `exec_command` and `write_stdin`. Configurable `processes` settings default to
  `defaultExecYieldMs: 50000`, `defaultPollYieldMs: 50000`, `maxYieldMs: 55000`,
  `defaultCommandTimeoutSeconds: 900`, `maxCommandTimeoutSeconds: 3600`,
  `maxScriptMs: 3600000`, and `completedSessionTtlMs: 3600000` (60 min,
  FIFO-bounded to 128 completed process sessions and 64 completed Code Mode
  executions, with up to 8 concurrent running executions), with monotonic
  `performance.now()` timing for `wallTimeMs` and execution deadlines.
- Each session's complete output is logged under
  `<storage.stateDir>/process-logs` (kept 15 minutes after exit; stale logs
  are reaped on start). Truncated output names that log and its size.
  Default output budget is 3000 tokens per response (`max_output_tokens`
  up to 100000). Timed-out runs report `timed_out` and `timeout_seconds`.
- Ctrl-C, terminate, the deadline and shutdown escalate to SIGKILL and close
  our pipe ends after 1 s; `shutdown()` waits for that. A stdin/stdout/stderr
  stream error fails only its session ("Process I/O failed").

## OAuth

Owner files: `src/server.ts`

- RFC 9207: the authorization-server metadata advertises
  `authorization_response_iss_parameter_supported`, and every `/authorize`
  redirect, including the SDK's error redirects, carries `iss`.
- ChatGPT's strict discovery also probes the bare
  `/.well-known/oauth-protected-resource` and the suffixed
  `/.well-known/oauth-authorization-server/mcp`; a GET-only `req.url`
  rewrite aliases both to the canonical documents the SDK serves.
- Redirects are limited to HTTP loopback callbacks (`localhost`,
  `127.0.0.1`, `[::1]`, with RFC 8252's any-port matching) or HTTPS callbacks
  on `oauth.allowedRedirectHosts`; userinfo and fragments are rejected both
  at registration and again before authorization redirects.
- The consent page shows the client name and ID, every exact registered
  callback URL, requested scopes and resource. Approval requires a random,
  server-stored, single-use nonce bound to the complete authorization request
  for ten minutes. `Origin` must match the request origin and
  `Sec-Fetch-Site`, when present, must be `same-origin`. A missing `Origin` is
  accepted only when `Sec-Fetch-Site` is also absent (treated as a
  non-browser client) and the POST presents a valid nonce; the owner password
  alone never authorizes a request. The consent page (and its password retry)
  sets `Referrer-Policy: same-origin`, because browsers omit `Origin` under
  `no-referrer`, and extends `form-action` with the validated callback
  origin, because browsers apply it to the redirect that follows the POST.
  The SDK's own parameter errors never redirect to a callback that is not
  allow-listed; that case is a local 400.
- Wrong consent passwords incur a fixed 100 ms delay and ten failures per IP
  block further approvals from that IP for the remainder of a 15-minute
  window; expired failure records are dropped together with expired nonces. Client registrations are capped by `oauth.maxRegisteredClients`
  (default 100); a full table returns 429 and logs a warning.
- Confidential client secrets are returned only during registration and
  persisted as SHA-256 digests; token and revocation requests hash submitted
  secrets and compare digests in constant time. Refresh-token rotation
  preserves each grant's first-issuance time when
  `oauth.refreshTokenAbsoluteTtlSeconds` is set (default `null`, retaining
  rolling lifetimes). Revocation only affects tokens owned by the requesting
  client.
- Migration 18 (`oauth-hardening`) first recreates any missing OAuth table
  (a database can record the original OAuth migration without its tables),
  converts existing cleartext client secrets
  in place, adds refresh-token issuance timestamps and the owner-fingerprint
  setting. The first start initializes the fingerprint without revoking
  existing grants; a later start with a different owner credential deletes
  all authorization grants, while keeping registered clients. Thus an
  existing client keeps its ID, secret and live refresh token when the owner
  credential is unchanged.
- Migration 19 (`oauth-client-secret-prefix`) losslessly prefixes legacy `r23`
  unprefixed 43-char base64url SHA-256 `client_secret` digests with `sha256:`
  without re-hashing them, restoring confidential `POST /token` refreshes while
  skipping already-prefixed `r24+` digests and public clients.

## Confinement

Owner files: `src/child-environment.ts`, `src/config.ts`, `src/process-sessions.ts`, `src/runtime/code-mode-executions.ts`, `src/local-agent-config.ts`, `src/local-agent-provider-registry.ts`, `src/local-agent-client.ts`, `src/roots.ts`, `src/workspaces.ts`, `src/pi-tools.ts`, `src/apply-patch.ts`, `src/artifact-tools.ts`, `src/server.ts`, `src/tool-surfaces/codex.ts`, `src/tool-surfaces/claude.ts`, `src/git-worktrees.ts`, `src/review-checkpoints.ts`, `src/local-agent-profiles.ts`, `src/workspace-web.ts`

- `DEVSPACE_OAUTH_OWNER_TOKEN` remains available to server configuration, then
  is removed from the server environment and filtered from explicit child
  environments. Process sessions, PTYs, local-agent drivers and the daemon
  use the filtered environment; Code Mode subprocesses go through the process
  session manager.
- Process sessions and Code Mode executions are recorded against the OAuth
  `clientId`; reads, stdin writes, polls and cancellation reject other
  identities. Calls without OAuth use the fixed `devspace:local` identity.
- Workspace descriptions revalidate the canonical root. File reads and patch
  reads use no-follow opens with file-identity checks; patch writes publish by
  rename, and artifact downloads anchor destination operations to opened
  directory descriptors where supported. Ancestors are checked immediately
  before path-based operations, from the file up to the canonical workspace
  root only, so symlinked system directories such as `/tmp` on macOS stay
  usable. A same-user process can still replace an
  ancestor directory between that check and pathname resolution; fully closing
  that residual race requires descriptor-relative operations for each path
  component. Artifact descendants are descriptor-anchored after the workspace
  root is opened, but resolving that initial root still has the ancestor race.
- Caller-provided Git base refs are limited to 256 characters, reject NUL and
  newlines, and follow `--end-of-options`; branch names are bounded and checked
  with `git check-ref-format`. Review commit refs are validated as SHA values
  and Git revision parsing also uses `--end-of-options`.
- Workspace agent profiles larger than 1 MiB are rejected before YAML parsing.
  Session cookies with malformed percent escapes are treated as absent.

## Defaults and serve

Owner files: `src/config-schema.ts`, `src/cli.ts`

- `ui.enabled` defaults to `false` (host-rendered widgets are opt-in) and
  `server.trustProxy` to `"loopback"` (one local reverse proxy);
  `schema/v1/devspace.schema.json` is regenerated.
- `serve` sets the process title `devspace-serve`, so host OOM or kill
  policies that match `node` do not pick it, and logs the effective bash
  timeout bounds.
- `serve` exits 1 with "devspace could not listen on ..." when it cannot
  bind, instead of first printing the "listening" banner, so systemd
  `Restart=on-failure` and `scripts/deploy.sh` see a failed start.

## Git

Owner files: `src/git.ts`, `src/git-worktrees.ts`

- Every git call has a timeout (10 s default; `add` 15 s, `diff` 20 s,
  `worktree` 15 s, `stash` 15 s), SIGTERM on expiry, `GIT_TERMINAL_PROMPT=0`
  and `LC_ALL=C`. A timeout fails with `git <args> timed out after <ms>ms`.
- `isInsideGitWorkTree` runs one `rev-parse --is-inside-work-tree`; only
  git's "not a git repository" answer means "not git", any other failure
  (git missing, timeout, dubious ownership) propagates. `getGitEligibility`
  uses it.
- `cleanupManagedWorktree` deletes stale DB rows whose path outside a changed
  `worktreeRoot` is confirmed absent on disk (`lstat` `ENOENT`), while any
  existing entry (including symlinks) or un-inspectable path outside
  `worktreeRoot` is still rejected via `assertAllowedPath` and never touched.

## Nested instruction discovery

Owner files: `src/workspaces.ts`

- Inside a git work tree, `findAvailableAgentsFiles` asks
  `git ls-files -co --exclude-standard` with a `:(glob)**/<name>` pathspec
  per instruction-file name, so `.gitignore` is honored and nested
  repositories and worktrees are not entered. Index entries that are not
  regular files on disk are dropped. No directory walk runs.
- Outside git, the walk reads each directory once (`readdir` with file
  types), skips subdirectories that are repository or worktree roots (a
  `.git` entry), and skips only directories it may not read
  (`EACCES`/`EPERM`); other errors propagate.

## Codex subagents

Owner files: `src/local-agent-*.ts`, `src/db/migrations.ts`

The other upstream providers (claude, opencode, pi, ACP) are unchanged.

- Model policy: `gpt-5.6-terra` and any `gpt-<version>` below `gpt-5.6` are
  refused with `MODEL_BLOCKED` at start, at continue, and when a turn's run
  input is built (persisted records, edited profiles). Codex turns with no
  model or effort from the request, profile or provider config use
  `gpt-5.6-luna` / `max`. Effort passes through to Codex unmodified. The
  Codex example profiles use admitted models.
- Sandbox: a codex provider instance may set `sandboxMode: "full-access"`
  (every turn runs with `danger-full-access`; default `"auto"`).
  Otherwise, before a sandboxed turn on Linux, a cached (60 s),
  de-duplicated `unshare -Ur true` probe classifies user namespaces as
  ok, denied or indeterminate. Denied fails with `SANDBOX_UNAVAILABLE`
  (the probe's stderr and the fix in `detail`) unless
  `subagents.sandboxFallback` is `"worktree-embedded"`, which runs write
  turns whose working directory resolves under `workspaces.worktreeRoot`
  without an OS sandbox (read-only turns are refused). Indeterminate always
  fails (retryable). Other drivers reject `sandboxMode`.
- Exposure: every unsandboxed turn is recorded before it starts. The agent
  record keeps the sandbox kind and warning plus a sticky
  `previouslyUnsandboxed`/`lastUnsandboxedAt`; the daemon logs
  `agent_run_unsandboxed`; observations and wait results carry `sandbox`,
  `previously-unsandboxed`, `last-unsandboxed-at` and `<warning>` elements.
  `devspace agents daemon status` reports `sandboxFallback` and the last
  probe outcome.
- Migrations: the fork's two sandbox migrations (`local-agent-sandbox-metadata`,
  `local-agent-sandbox-exposure`) are numbered right after upstream's last
  migration, currently 16 and 17. Fork releases up to r22 recorded them as
  7 and 8, which upstream later assigned to its own migrations;
  `migrateDatabase` first moves recorded fork migrations, by name, to their
  current numbers, so the history check accepts the database and upstream's
  migrations at the old numbers run. A future rebase that adds upstream
  migrations renumbers the fork's the same way. Databases from r22 keep the
  unused `error_backend`, `error_stage` and `error_fallback_available`
  columns.

## Agent daemon

Owner files: `src/local-agent-daemon*.ts`, `src/local-agent-codex.ts`, `src/cli.ts`

- Ownership is an exclusive transaction on `<stateDir>/agentd.lock.sqlite`
  held for the daemon's lifetime. The kernel releases it if the owner
  crashes, so a contender never decides ownership from PID liveness alone;
  the PID lock file is still published inside that transaction.
- A failed start tears down its socket server, timers and files while it
  still owns the lock, then releases it.
- `devspace agents daemon stop` refuses with `DAEMON_BUSY` (and the active
  turn count) while turns or workflows run; `--force` stops anyway.
- `daemon_stopping` records the reason (`idle_timeout`, `stop_requested`,
  `SIGINT`, `SIGTERM`); uncaught exceptions and unhandled rejections are
  written to `agentd.log` before exit 1.
- Managed worktree workspaces (under `worktreeRoot`, possibly outside the
  allowed roots) are admitted for agent commands and daemon runs by their
  durable session record, without `DEVSPACE_EXPERIMENTAL_WORKFLOWS`.
- The Codex app-server's `close()` destroys our pipe ends even when
  descendants keep them open, and a turn rejected while `turn/start` is
  pending is observed instead of becoming an unhandled rejection.
