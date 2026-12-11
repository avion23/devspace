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

## Command and read behavior

Code Mode (`tools.codeMode: true`, default) splits MCP calls into a read-only plane (`query`, `wait`) that runs without host approval and a mutating write plane (`execute`, `cancel`) so remote hosts can batch lookups and keep long commands under the ~60 s HTTP ceiling:

```mermaid
flowchart LR
    Open["open_workspace (workspace_id + tools.*)"] --> Query["query (read-only: read, list, search, git_read, job_*)"]
    Open --> Execute["execute (write plane: write, edit, bash, agent_run)"]
    Execute -->|"yields after yield_time_ms"| Handles["Running handles (exec_..., proc_..., agt_..., wfl_...)"]
    Handles --> Wait["wait (read-only: block on handles)"]
    Handles --> Cancel["cancel (write plane: stop handles)"]
```

Inside `execute`, `tools.bash` and `tools.exec_command` run synchronously until completion unless `yield_time_ms` is passed. If the script or process exceeds the yield window, it continues in the background and returns a handle (`execution_id: "exec_..."` or `job_id: "proc_<session_id>"`) so the host can call `wait` or `tools.job_log` instead of polling with `write_stdin` or `sleep`.

On direct MCP calls (`tools.codeMode: false`), if `running` is true on a process session, poll `write_stdin` with the same `workspace_id` and `session_id` (do not rerun the command; send `chars="\u0003"` to cancel the owned process group).

Because remote MCP hosts enforce a ~60 s HTTP call timeout, process and Code Mode calls yield after `50 s` by default (capped at `55 s`) and return a handle before the transport disconnects. Commands continue across polls up to a `15 min` default deadline (`60 min` max), with truncated output naming the full session log; see [process and Code Mode defaults](PATCHES.md#processes-code-mode-and-bash) for all `processes.*` configuration keys.

Text `read` streams only the requested range with bounded output so large files do not hit string-size limits (the 5 MiB cap applies only to images), while file, patch, and process tools enforce workspace-root confinement, no-follow symlink checks, and per-client session isolation (see [read](PATCHES.md#read) and [confinement](PATCHES.md#confinement) details).

## Upgrading

Install newer fork releases by repeating the [install steps](#install) from the target tag.

If upgrading from a release based on upstream `1.0.8`:
- Stop any running agent daemon with the old binary (`devspace agents daemon stop`) and back up `devspace.sqlite` before starting the new release.
- First start migrates `~/.devspace/config.json` to `config.jsonc` (`config.json.v1.0.bak`) and rejects unknown top-level keys; legacy UI/proxy `DEVSPACE_*` env vars are no longer read.
- The SQLite state database migrates in place — see [OAuth migrations](PATCHES.md#oauth) and [Codex subagent migrations](PATCHES.md#codex-subagents).

## Development

```bash
npm ci
npm run typecheck
npm run lint
npm run build
npm test
node scripts/smoke.mjs
```

`npm run build` is required before `npm test` after local edits because `behavior-tests/*.test.mjs` run against `dist/`. See [`DEVELOPMENT.md`](DEVELOPMENT.md) for local QA seeding, replay suites, and release workflows, and [`PATCHES.md`](PATCHES.md#build-release-and-tests) for build and test deltas.

## WARNING

Do NOT run any of these on a host running this fork — each replaces it with upstream registry code:

- `npm install -g @waishnav/devspace` or `npm i -g @waishnav/devspace`
- `npm update -g`, `npm upgrade`, `npm update -g @waishnav/devspace`
- upstream's `install/install.sh` or `install/install.ps1`

Install upgrades only from this repository's release tags.

## License

MIT. Original © the upstream @waishnav/devspace author; patches © 2026 avion23.
