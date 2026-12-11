# Development

How to build, QA, and release DevSpace from a source checkout. For contribution policy, see [CONTRIBUTING.md](CONTRIBUTING.md).

Use the published DevSpace installation for normal work. Develop against a
checkout-local fork of your configuration and state.

## Prerequisites

Use Node `>=22.19 <27`, npm, Git, and Bash (Git Bash or WSL on Windows).

Real-host QA with ChatGPT also needs a public HTTPS URL forwarding to the local
server. You own the tunnel or reverse proxy.

## Local QA state

Use the published DevSpace installation for normal work, and seed an isolated checkout-local `.devspace-dev/` copy before running `npm run dev` (it never falls back to your normal state):

```bash
npm ci
npm run dev:seed   # copies config, auth, profiles, SQLite backup from ~/.devspace (or $DEVSPACE_CONFIG_DIR)
npm run dev        # stop any installed DevSpace server sharing the port first
```

- Each worktree owns its `.devspace-dev/` snapshot; pass `DEVSPACE_CONFIG_DIR` consistently to `dev:seed` and `dev:reset` if your normal config lives outside `~/.devspace`.
- Refresh tokens rotate on use, so QA snapshots can diverge from your main install and require re-authentication.
- Reset state and re-test migrations with `npm run dev:reset && npm run dev`. Startup rejects renamed or unknown migration versions — always renumber rather than reusing numbers.

## Run verification

```bash
npm run typecheck
npm run lint
npm run build
npm test
```

## Replay provider conformance

Build first, then run the suite:

```bash
npm run build
npm run qa:agents
npm run qa:agents -- pi --scenario stop
npm run qa:agents -- claude --live
npm run qa:agents -- <provider> --record
```

The seven scenarios (`run-wait`, `continue`, `read-only`, `stop`, `events`, `missing-command`, `worktree`) run against an isolated Git fixture. Default replay uses a transcript shim (no binary/login/quota needed, does not verify real provider edits), whereas `--live` runs real providers and `--record` rewrites transcripts for `test/agents-replay/providers.ts`. See [test/agents-replay/README.md](test/agents-replay/README.md) for adding providers, scrubbing personal data, and troubleshooting.

## Replay MCP calls and widgets

```bash
npm run qa -- --list
npm run qa -- --no-build
npm run qa -- --no-build codex-edit-review
npm run qa -- --serve --no-browser codex-edit-review
```

`npm run qa` runs scripted MCP calls against an isolated server with no seeded state required. Unless `--no-build` is passed, `scripts/qa/run.ts` runs `pnpm build:app` (so either install `pnpm` or build via `npm run build` and pass `--no-build`), and both default browser QA and `--serve` check for `agent-browser` on `PATH`. See [.agents/skills/replay-qa/SKILL.md](.agents/skills/replay-qa/SKILL.md) for scenarios and PR evidence capture; stop any `--serve` process when finished.

## Build the website

`website/` is a standalone npm package. From the repository root:

```bash
cd website
npm ci && npm run build
npx blume validate
```

See [website/README.md](website/README.md). If `blume dev` is already running,
the normal build refuses to run; use `npx blume build --isolated` for output in
`.blume-verify/dist`.

## Publish a release

This fork does not use GitHub Actions release workflows or publish to npm. From a
clean `main` branch equal to `origin/main`, run:

```bash
scripts/release.sh rN
```

See [PATCHES.md](PATCHES.md#build-release-and-tests) for the full release, tarball smoke-test, and multi-platform deploy steps.
