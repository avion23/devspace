# devspace (patched fork)

DevSpace is a local Streamable HTTP MCP server that exposes workspace-scoped coding tools and bounded subagent and workflow orchestration to MCP hosts.

This repository is a maintained fork of [`@waishnav/devspace`](https://github.com/Waishnav/devspace) (MIT), rebased on upstream `Waishnav/devspace` `v1.1.1`, with tracked runtime, filesystem, process, sandbox, and local-agent changes. See [`PATCHES.md`](PATCHES.md) for current fork deltas (`git log` holds the commit history). The package `name` and `bin` entries are unchanged, so it installs as a drop-in replacement at the same paths; upstream user documentation lives in [`website/docs/`](website/docs/).

## Install

`dist/` is not committed, so install from a release tag by building and packing a tarball (`npm pack` runs `prepare`, which runs `npm run build`):

```bash
git clone --branch <tag> https://github.com/avion23/devspace.git
cd devspace
npm ci --ignore-scripts && npm pack && npm i -g <tarball>
```

For hosts managed by `systemd` (Linux) or `launchd` (macOS), the fork maintainer's optional service helper `scripts/deploy.sh <tag>` automates the clone, tarball install, service restart, and `/healthz` + `/mcp` checks.

## Upgrading from a release based on upstream 1.0.8

- Configuration moved to `~/.devspace/config.jsonc`. On first start, `~/.devspace/config.json` is migrated and renamed to `config.json.v1.0.bak`. The migration refuses unknown keys (for example a stray top-level `providers`); remove them first. Settings such as `DEVSPACE_TRUST_PROXY` or `DEVSPACE_WIDGETS` are no longer read from the environment; only `DEVSPACE_OAUTH_OWNER_TOKEN`, `DEVSPACE_CONFIG_DIR`, and the experimental and agent-daemon variables are.
- The state database is migrated in place on first start (see [`PATCHES.md` — OAuth migrations](PATCHES.md#oauth-srcserverts) and [Codex subagent migrations](PATCHES.md#codex-subagents-srclocal-agent-ts-srcdbmigrationsts)). Keep a copy of `devspace.sqlite` until the new release has started once.
- Stop the old agent daemon (`devspace agents daemon stop`, with the old release, when no turn is running) before installing.

## Command and read behavior

Code Mode (`tools.codeMode: true`, default) splits MCP calls into a read-only plane (`query`, `wait`) that runs without host approval and a mutating write plane (`execute`, `cancel`) so remote hosts can batch lookups and keep long commands under the ~60 s HTTP ceiling:

```mermaid
flowchart LR
    Open["open_workspace (workspace_id + tools.*)"] --> Query["query (read-only: read, list, search, git_read, job_*)"]
    Open --> Execute["execute (write plane: write, edit, bash, agent_run)"]
    Execute -->|"yields after yield_time_ms"| Handles["Running handles (exec_..., proc_..., agt_...)"]
    Handles --> Wait["wait (read-only: block on handles)"]
    Handles --> Cancel["cancel (write plane: stop handles)"]
```

Inside `execute`, `tools.bash` and `tools.exec_command` run synchronously until completion unless `yield_time_ms` is passed. If the script or process exceeds the yield window, it continues in the background and returns a handle (`execution_id: "exec_..."` or `job_id: "proc_<session_id>"`) so the host can call `wait` or `tools.job_log` instead of polling with `write_stdin` or `sleep`.

On direct MCP calls (`tools.codeMode: false`), if `running` is true on a process session, poll `write_stdin` with the same `workspace_id` and `session_id` (do not rerun the command; send `chars="\u0003"` to cancel the owned process group).

Because remote MCP hosts enforce ~60 s HTTP call limits, `processes` defaults yield control before the transport times out while allowing commands and scripts to run longer; `timeout` is the execution deadline across polls, and truncated output names a log file holding the full output:

| Key (`processes.*`) | Default | Purpose |
| :--- | :--- | :--- |
| `defaultExecYieldMs` | `50000` (50 s) | Wait window before returning a running session or script on start |
| `defaultPollYieldMs` | `50000` (50 s) | Wait window while polling a running session or script |
| `maxYieldMs` | `55000` (55 s) | Maximum model-facing yield window for shell, poll, and Code Mode calls |
| `defaultCommandTimeoutSeconds` | `900` (15 min) | Default `bash` execution deadline across polls |
| `maxCommandTimeoutSeconds` | `3600` (60 min) | Maximum `bash` execution deadline allowed |
| `maxScriptMs` | `3600000` (60 min) | Maximum lifetime of a Code Mode script and its inner commands |
| `completedSessionTtlMs` | `3600000` (60 min) | Retention window for completed process sessions and Code Mode results |

Text reads stream only the requested range with bounded output; the 5 MiB size guard applies only to images. `read` also accepts the exact `~/.claude/CLAUDE.md` file read-only, but not its directory, siblings, or a symlink redirecting it.

## Development

```bash
npm ci
npm run typecheck
npm run lint
npm run build
npm test
node scripts/smoke.mjs
```

`npm run build` is required before `npm test` after local edits because `behavior-tests/*.test.mjs` run against `dist/`.

## Release, upgrade, revert

```bash
scripts/release.sh rN        # test, tag, push, and deploy a new revision from main
scripts/deploy.sh <tag>      # optional helper: install a tag and restart the host service
```

See [`PATCHES.md`](PATCHES.md#build-release-and-tests-packagejson-scripts-github).

## WARNING

Do NOT run any of these on a host running this fork — each replaces it with upstream registry code:

- `npm install -g @waishnav/devspace` or `npm i -g @waishnav/devspace`
- `npm update -g`, `npm upgrade`, `npm update -g @waishnav/devspace`
- upstream's `install/install.sh` or `install/install.ps1`

Upgrades come ONLY from this repo's tags (install manually from the new tag, or run `scripts/deploy.sh <new-tag>` on a service-managed host).

## License

MIT. Original © the upstream @waishnav/devspace author; patches © 2026 avion23.
