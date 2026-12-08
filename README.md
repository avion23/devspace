# devspace (patched fork)

Maintained fork of [`@waishnav/devspace`](https://github.com/Waishnav/devspace) (MIT), rebased on the upstream `v1.1.1` tag, with tracked runtime, filesystem, process, sandbox, and local-agent changes. See [`PATCHES.md`](PATCHES.md) for what the fork currently changes vs upstream; `git log` has the history. The package `name` and `bin` entries are unchanged, so this fork is a drop-in replacement installed at the same paths. Upstream's user documentation lives in `website/docs/`.

## Install

```
scripts/deploy.sh <tag>
```

`deploy.sh` clones the tag, builds it (`dist/` is not committed), installs the
packed tarball globally, and restarts the service (`devspace.service` on Linux via `systemd`, or `com.avion.devspace` on macOS via `launchd`). Without the service,
do the same by hand: clone the tag, `npm ci --ignore-scripts`, `npm pack`,
`npm i -g <tarball>`.

## Upgrading from a release based on upstream 1.0.8

- Configuration moved to `~/.devspace/config.jsonc`. On first start,
  `~/.devspace/config.json` is migrated and renamed to
  `config.json.v1.0.bak`. The migration refuses keys it does not know
  (for example a stray top-level `providers`); remove them first.
  Settings such as `DEVSPACE_TRUST_PROXY` or `DEVSPACE_WIDGETS` are no
  longer read from the environment; only `DEVSPACE_OAUTH_OWNER_TOKEN`,
  `DEVSPACE_CONFIG_DIR` and the experimental and agent-daemon variables are.
- The state database is migrated in place on first start (see PATCHES.md,
  "Migrations"). Keep a copy of `devspace.sqlite` until the new release has
  started once.
- Stop the old agent daemon (`devspace agents daemon stop`, with the old
  release, when no turn is running) before installing.

## Command and read behavior

Code Mode (`tools.codeMode: true`) is enabled by default so remote MCP hosts can
batch read-only inspections in `query`, run writes/shell/subagent dispatches in
`execute`, wait on handles in `wait`, and cancel handles in `cancel`. Inside
`execute`, `tools.bash` and `tools.exec_command` wait synchronously until
completion unless `yield_time_ms` is passed; when a process stays running, it
returns `job_id: "proc_<session_id>"` so the script can return that handle for
read-only `wait` / `tools.job_log` rather than looping `write_stdin` or
`sleep` inside `execute`.

On direct MCP calls (`tools.codeMode: false`), if `running` is true on a process
session, poll `write_stdin` with the same `workspace_id` and `session_id` (do
not rerun the command; send `chars="\u0003"` to cancel the owned process
group). Across both modes, defaults are configurable under `processes`
(`defaultExecYieldMs`: 50 s, `defaultPollYieldMs`: 50 s, `maxYieldMs`: 55 s,
`defaultCommandTimeoutSeconds`: 900 s, `maxCommandTimeoutSeconds`: 3600 s,
`maxScriptMs`: 60 min, `completedSessionTtlMs`: 60 min), `timeout` is the
execution deadline across polls, and truncated output names a log file that
holds all of it.

Text reads stream only the requested range, with bounded output; the 5 MiB
guard applies only to images. `read` also accepts the exact
`~/.claude/CLAUDE.md` file, read-only, but not its directory, siblings, or a
symlink that redirects it.

## Development

```
npm ci
npm run typecheck
npx oxlint
npm test
node scripts/smoke.mjs
```

## Release, upgrade, revert

```
scripts/release.sh rN        # test, tag, push, deploy a new revision from main
scripts/deploy.sh <tag>      # install a tag and restart; the previous tag reverts
```

See [`PATCHES.md`](PATCHES.md#build-release-and-tests-packagejson-scripts-github).

## WARNING

Do NOT run any of these on a host running this fork — each replaces it with upstream registry code:

- `npm install -g @waishnav/devspace` or `npm i -g @waishnav/devspace`
- `npm update -g`, `npm upgrade`, `npm update -g @waishnav/devspace`
- upstream's `install/install.sh` or `install/install.ps1`

Upgrades come ONLY from this repo's tags: `scripts/deploy.sh <new-tag>`.

## License

MIT. Original © the upstream @waishnav/devspace author; patches © 2026 avion23.
