# Plan 02 — Webapp-critical API parity

Make `https://design.localhost/` (or any host serving the built `dist/`) a fully usable Doop webapp
against `doopd`, matching upstream stable behavior for the features the browser client calls.

This is the largest slice. Split into sub-PRs by feature area (each merges independently); the order
below is the suggested sequence. Every sub-slice must keep `bun run build:native` and
`bun run test:native` green.

## Step 0 — inventory (do this first, commit the result)

Generate the authoritative endpoint list the webapp needs:

```sh
cd <upstream-main checkout>
grep -rhoE "['\"\`]/api/[a-zA-Z0-9_/:\$.-]+" src/ --include='*.ts' --include='*.tsx' | sort -u
grep -rhoE "authClient\.[a-zA-Z]+" src/ --include='*.ts' --include='*.tsx' | sort -u
```

Commit the output as `docs/native-parity/evidence/webapp-endpoints.md` in the fork, grouped by
feature area (auth, me/account, canvases, frames, comments, feedback, tokens, fonts, agents,
automations, billing, admin, community, integrations, notifications, workspaces, misc). For each
endpoint record: method+path, request/response shape (read the caller in `src/`), and the upstream
handler file under `server/` (routers are mounted in `server/index.ts`; handlers live in the
`server/*.ts` modules).

## Step 1 — auth and session (blocks everything else)

Upstream uses better-auth (`server/auth.ts`, client in `src/lib/auth.ts` with
`genericOAuthClient` + `oneTimeTokenClient` plugins). The webapp expects `/api/auth/*` (sign-in,
session, sign-out) and cookie sessions for `/api/*` calls.

Native constraints: scriptc lowering is limited (see `docs/scriptc-native.md` boundaries); better-auth
and its plugin graph may not compile. Decide and document one of:

- **A (preferred if feasible):** implement the better-auth HTTP contract natively for the methods the
  webapp actually calls (email/password sign-up/sign-in, `get-session`, `sign-out`, OAuth only if
  used), storing users/sessions in the native SQLite DB (`server/native/db.ts`). Cookie handling in
  Hono is straightforward.
- **B (fallback):** a native session shim that satisfies the same endpoints with a single local
  account (like the current loopback dev key) and auto-signs-in the browser, clearly marked as
  local-mode auth. Cloud accounts, OAuth and multi-user stay out of scope and are documented as such.

Acceptance: the webapp loads, signs in (or auto-authenticates in local mode), and `/api/me`
returns the native account. `doop login` CLI flow (`/cli/connect`, `/cli/exchange`) keeps working.

## Step 2 — core canvas data plane

Port, in this order, backed by the native SQLite schema (extend `server/native/db.ts` as needed;
keep migrations idempotent like the existing `CREATE TABLE IF NOT EXISTS` style):

1. `GET /api/me`, account/avatar basics the shell needs.
2. Canvas CRUD + list (`/api/canvases*`): create/read/update/delete, pages, ordering — mirror
   upstream shapes from `server/canvasWrites.ts`, `server/canvases*.ts`.
3. Frame CRUD + geometry/HTML (`/api/frames*`): the webapp reads/writes frame HTML through
   `/api/v1/frames/:id/html` (already native) but the UI also uses `/api/frames/*` REST routes —
   reconcile both to one storage model.
4. Assets (`/api/assets*`, `/a/:id` already exists): upload tickets exist natively
   (`upload_tickets` table); wire the webapp's upload flow.
5. Comments (`/api/comments*`) and feedback (`/api/feedback*`): tables exist natively
   (`comments`); match upstream response shapes.
6. Tokens (`/api/tokens*` or wherever `get_tokens`/`set_tokens` persist): native MCP already has
   `create_tokens`/`get_tokens`; expose the same data over REST for the UI.
7. Fonts (`/api/fonts*`) if the UI blocks on it; otherwise mark deferred.

For each endpoint: copy the upstream handler's **response shape exactly** (the webapp is the
contract), reimplement the logic against native DB/render modules, and add a route test to
`scripts/test-native-e2e.mjs` (it already boots `doopd` and asserts endpoints).

## Step 3 — realtime

Upstream realtime lives in the canvas room (WebSocket): cursors, presence, frame edits, agent
status, activity feed. Native `server/native/ws.ts` only broadcasts `hello`/`client`.

- Inventory the WS message types the webapp sends/expects (search `src/` for the socket client,
  e.g. `src/lib/*Socket*` or `useCanvasSocket`) and the upstream room implementation.
- Extend `server/native/ws.ts` message-by-message, keeping the native broadcast structure. Cursors
  and presence are the minimum viable set; agent status/activity feed can follow.
- Verify two browser tabs on the same canvas see each other's cursors.

## Step 4 — rendering parity for the UI

The UI renders frames in sandboxed iframes from stored HTML; screenshots/previews come from
`/api/v1/frames/:id/html?form=rendered`, `/i/:file`, `get_frame_screenshot`. The native renderer
(`server/native/render.ts`) already covers PNG/JPG/PDF via chrome-headless-shell. Remaining gaps
called out in `docs/scriptc-native.md`: no browser pool/lease/recycle, `inspect_frame` returns
metadata only, layer export refused, multi-frame PDF refused. Close whichever of these the webapp
actually exercises; document the rest as known boundaries in the plan's evidence file.

## Explicitly out of scope (document, don't build)

Billing, admin, community, integrations (Linear/Slack/Meta), automations, notifications, GitHub app,
OIDC, APNs, account deletion, analytics, chatgpt-app. If the webapp hard-requires any of these to
render its shell, implement read-only stubs that return empty/disabled states and record them in
`docs/native-parity/evidence/webapp-endpoints.md` as `stub:`.

## Acceptance criteria

- Fresh `doopd` + built `dist/` : sign in, create a canvas, add/edit frames, see live cursors from a
  second tab, upload an asset, leave a comment, edit tokens — all without console errors that block
  the core loop.
- `scripts/test-native-e2e.mjs` covers every ported endpoint family.
- Parity evidence doc updated: each webapp endpoint marked `native`, `stub:`, or `deferred:` with
  the upstream handler reference.
