# Native parity program

Goal: the scriptc-native server (`doopd`, `server/native/`) reaches 1:1 feature parity with stable
upstream (`doop-design/doop` `main`, currently `v0.16.0`+), keeps better resource stats, ships from
this fork (`espetro/doop`, branch `beta/native-cli`), and installs with one command.

## Repos and worktrees

- Fork work (this branch): `/Users/josocjoq/.worktrees/doop-upstream/native-cli-beta` on `beta/native-cli`.
- Upstream reference checkout: `/Users/josocjoq/.worktrees/doop-upstream/upstream-main`, detached at
  `upstream/main` (`023ff900`). Cloud agents should `git fetch upstream` and check out `upstream/main`
  (or the latest `v*` tag) in their own worktree; never commit to the upstream remote.
- Merge state: `beta/native-cli` already contains all of `upstream/main` as of `023ff900`
  (merge `78d2a536`). Re-merge `upstream/main` at the start of every parity slice.

## Evidence summary (verified 2026-12-01)

| Area           | Upstream stable                                                                      | Native `doopd`                                                     |
| -------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Server modules | 151 files in `server/`                                                               | 5 files in `server/native/`                                        |
| HTTP routes    | 229 registrations                                                                    | 15 + 3 under `/api/v1`                                             |
| MCP tools      | 56 canvas tools (`server/mcp.ts`) + ~14 component tools (`server/componentTools.ts`) | 21 tools                                                           |
| Auth           | better-auth, `/api/auth/*`, session cookies                                          | `Authorization: Bearer` agent keys only (`dpk_dev_local` loopback) |
| Database       | drizzle + Postgres (pglite in dev)                                                   | SQLite (`DOOP_NATIVE_DB`), 7 tables                                |
| Realtime       | rich WS (cursors, presence, agent status, activity)                                  | minimal hello/client broadcast (`server/native/ws.ts`, 159 lines)  |
| Rendering      | Puppeteer browser pool (`server/renderBrowser.ts`)                                   | chrome-headless-shell CLI renders (`server/native/render.ts`)      |
| Web client     | built `dist/` served by Express                                                      | built `dist/` served from `app-root/` (added in `129410d6`)        |

Measured native stats (macOS arm64, idle): `doopd` 7.98 MB binary, ~34 ms to healthy, ~8.4 MB RSS.
Upstream baseline numbers come from the Linux CI bench (plan 01).

## Plans

Execute in this order; each plan is self-contained for one cloud agent.

1. `01-release-and-bench.md` — CI benchmark harness + release pipeline. Quick win, unblocks the
   stats claim. Tag `native-v0.2.0-beta.1` when it lands.
2. `02-webapp-api.md` — port the webapp-critical HTTP API + auth + realtime so `design.localhost`
   is a fully usable design tool. Largest slice; split into sub-PRs per feature area.
3. `03-mcp-parity.md` — port the remaining upstream MCP tools (56 canvas + component tools) onto the
   native tool registry.
4. `04-local-wiring.md` — assessment and rollout for pointing the `doop` CLI and MCP clients at a
   running local instance instead of the cloud account.

## Rules for cloud agents

- Branch from `beta/native-cli`, one PR per plan (or per sub-slice in plan 02), conventional commits,
  no co-author trailers.
- Never weaken or delete upstream code; native code lives under `server/native/` and must keep
  compiling with `bun run build:native` (scriptc). Check `docs/scriptc-native.md` for the current
  boundaries before adding dependencies.
- Verify with `bun run build:native`, `bun run test:native`, `bunx tsgo --noEmit` (heavy compiles
  under `flock /tmp/tsc.lock` locally; CI has no such constraint), and the e2e script
  `scripts/test-native-e2e.mjs`.
- Keep `DOOP_NATIVE_DEV_KEY` loopback behavior intact; production auth hardening is plan 02 scope.
