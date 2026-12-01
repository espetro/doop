# Plan 04 — Local-instance wiring for CLI and MCP

Assessment + rollout for using a running local `doopd` instead of the cloud account, so the user
never has to log in again when a local instance is up.

## Current state (verified 2026-12-01)

- CLI (`cli/doop/*.ts`, bundled to `public/cli/doop.mjs` and the native `doop` binary):
  - Server resolution order: `--server <origin>` > `DOOP_SERVER` env > project
    `.doop/config.json` `server` > `DEFAULT_SERVER` (`doop.design`) — see
    `cli/doop/project.ts:179-212`.
  - Credentials: `~/.config/doop/credentials.json` (0600), one agent key per server, written by
    `doop login`; override with `DOOP_API_KEY` + `DOOP_AGENT_NAME` env.
  - Login flow: `doop login --server <origin>` uses `/cli/connect` → user approves in browser →
    `/cli/exchange` returns an agent key. Native `doopd` implements all three routes
    (`server/native/app.ts` lines ~640-690), so `doop login --server https://design.localhost`
    should work today (verify; the loopback dev key `dpk_dev_local` also works via `DOOP_API_KEY`).
- MCP clients on this machine are already wired to the local instance:
  - Claude Code (user scope): `https://design.localhost/mcp` with `Authorization: Bearer dpk_dev_local`.
  - Bifrost: MCP client `doop` → `https://design.localhost/mcp`, healthy, 21 tools,
    `allow_on_all_virtual_keys` + `allow_by_default`.
- Local instance serving: oxmgr process `doop-native` on `127.0.0.1:4400`, portless alias
  `design.localhost` → 4400, `DOOP_NATIVE_ORIGIN=https://design.localhost`, web assets in
  `~/.local/share/doop-native/app-root`.

## Gap

Nothing auto-selects the local instance. Every new shell, project, or agent defaults to
`doop.design` (cloud) unless the user passes `--server`/`DOOP_SERVER` or has logged in per-server.
The user wants: local instance running ⇒ CLI/MCP just use it.

## Recommended design (implement as one small PR)

1. **CLI auto-detect (opt-in, safe default):** in `cli/doop/project.ts` server resolution, after
   explicit `--server`/`DOOP_SERVER`/project config and before `DEFAULT_SERVER`, probe local
   candidates in order and use the first that answers `GET /healthz` with `{"native":true}`:
   - `https://design.localhost` (portless alias; system-trusted CA)
   - `http://127.0.0.1:4400`
   - `http://localhost:4400`
     Probe with a short timeout (≤300 ms), cache the result for the process, and only probe when no
     explicit server was named (never override `--server`, `DOOP_SERVER`, or a project config — those
     are deliberate choices). Print a one-line notice on first use (`using local doopd at …`) so the
     behavior is never silent. Env kill-switch: `DOOP_NO_LOCAL=1` disables probing.
     Auth for the detected server: use `DOOP_API_KEY` if set, else the per-server credential from
     `credentials.json` if present, else fall back to the cloud flow only if the local server rejects
     (local `doopd` accepts the loopback dev key; for a locked-down local server the user runs
     `doop login --server <origin>` once).
2. **MCP wiring stays explicit but documented:** MCP servers are configured per-client
   (Claude `~/.claude.json`, Bifrost REST, opencode config). Add a short section to
   `docs/scriptc-native.md` ("Connecting agents") with the exact `claude mcp add` command and the
   Bifrost `POST /api/mcp/client` payload used here, so any machine can reproduce it. Do not try to
   auto-rewrite other tools' configs.
3. **Health contract:** keep `GET /healthz` → `{"ok":true,"native":true}` stable — the CLI probe
   depends on it. Add a regression assertion in `scripts/test-native-e2e.mjs`.

## Acceptance criteria

- With `doop-native` running and no env vars, `doop whoami` in a fresh shell resolves to the local
  server (after one `doop login --server https://design.localhost` or with `DOOP_API_KEY` set).
- `--server`, `DOOP_SERVER`, and project `.doop/config.json` always win over auto-detect;
  `DOOP_NO_LOCAL=1` disables it.
- Cloud-only machines (no local `doopd`) see zero behavior change: probe fails fast, default
  `doop.design` flow untouched.
- Docs updated; e2e test covers the probe.

## Notes

- The native CLI binary (`public/cli/doop`) is built from the same `cli/doop/*.ts` sources by
  `scripts/build-doop-cli-native.mjs`, so the auto-detect ships in both the `.mjs` bundle and the
  native binary.
- If plan 02 Step 1 lands real multi-user auth, revisit whether auto-detect should prefer a
  configured server over probing; keep the probe conservative regardless.
