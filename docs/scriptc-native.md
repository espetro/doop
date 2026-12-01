# The scriptc-native server

Doop has a thin native backend in `server/native`. It is the part of the app that can be one static executable
built with [scriptc](https://github.com/vercel-labs/scriptc): the canvas document store, frame REST API,
stateless MCP endpoint, design tokens, components, assets, CLI sign-in, and the websocket room transport. The
browser, desktop and mobile UI platforms are outside this program.

The production Express server remains the full application server. The native server is a separate graph
because scriptc compiles a whole program at once; importing the production server's Express, drizzle, auth,
browser-rendering, email and integration dependencies makes the graph too large and includes packages scriptc
cannot lower.

## Build and run

```bash
bun run build:cli:native   # the native CLI the native server serves at /cli/doop
bun run build:native       # public/native/doopd
PORT=4400 ./public/native/doopd
```

The store is SQLite through `node:sqlite`, by default `data/native/doop.sqlite` under the working directory.
Set `DOOP_NATIVE_DB` to choose another file. `DOOP_NATIVE_ORIGIN` should be the public origin when it is not
`http://localhost:$PORT`; asset, upload, screenshot and export URLs are built from it.

Rendering uses Chrome through `server/native/render.ts`. The resolver order is `DOOP_CHROME_PATH` or
`CHROME_PATH`, an existing `chrome-headless-shell` on `PATH` or in the doop/Puppeteer caches, a system
Chrome/Chromium/Edge/Brave, and only then a pinned Chrome for Testing `chrome-headless-shell` download into
`DOOP_RENDERER_CACHE` (default: the platform cache directory under `doop/`). `DOOP_CHROME_VERSION`,
`DOOP_CHROME_SHA256`, `DOOP_CHROME_NO_DOWNLOAD=1`, `DOOP_CHROME_SKIP_SYSTEM=1` and `DOOP_RENDER_CONCURRENCY`
(default 2, max 8) control the download and render paths. Each render is one browser process using its own
screenshot/PDF command line; there is no CDP client or long-lived browser pool in the native proof.

For local development the server creates the loopback key `dpk_dev_local` and prints it at startup. Use it
only against a local server:

```bash
export DOOP_SERVER=http://127.0.0.1:4400
export DOOP_API_KEY=dpk_dev_local
doop whoami
```

Real CLI sign-in also works without a database-backed account: `doop login --server http://127.0.0.1:4400`
uses the same PKCE exchange as the production server, and the approval page mints an agent key for the local
native store. `doop logout` revokes it.

## What is implemented

- `/mcp`: stateless JSON-RPC tools used by the CLI, including the guide, canvases, tokens, components,
  comments, feedback shape, asset upload tickets, frame screenshots, image export URLs and single-frame PDF
  export.
- `/api/v1`: frame HTML reads and writes, optimistic concurrency through `doop-frame`, `ETag` and `If-Match`,
  and frame creation.
- `/i/:frameId.png|jpg`: public frame image renders with `scale`, `quality` and `download` query options.
- `/cli/connect`, `/api/cli/connect`, `/cli/exchange` and `/cli/sign-out`: CLI browser/headless sign-in.
- `/u/:token` and `/a/:id`: one-time local-file upload tickets and immutable asset reads.
- `/room/:canvasId`: a websocket endpoint implemented directly on `node:http` upgrade sockets.
- `/cli/doop` and `/cli/doop.mjs`: the CLI artifacts when they have been built.
- Static files under `dist` are served when the web client has been built, but the full browser application's
  production API contract is not part of the native backend yet.

`bun run test:native` builds any missing native artifacts, starts the native server on a scratch database and
checks the native CLI end to end: authentication, canvas creation, websocket handshake, frame push/pull,
tokens, components and asset upload. Set `DOOP_NATIVE_E2E_RENDER=1` to add a real screenshot render; that path
needs a Chrome binary and may download `chrome-headless-shell` on first use.

## Current boundaries

The native renderer is a proof, not the production renderer. It renders whole frames to PNG/JPG/PDF through
Chrome's command line, but it has no browser pool, lease, recycle or wedge handling; every render pays a
process startup. `inspect_frame` still returns frame metadata rather than DOM measurements, layer export is
refused, multi-frame PDF export is refused, and component previews use the component's main frame when one
exists or a simple stored-template sheet otherwise. Human feedback is represented as an empty queue;
comments can be listed and answered. The production server's accounts, workspaces, permissions, billing,
integrations, Postgres schema, agent runners, MCP SDK feature surface and browser-client realtime document
protocol are not yet reproduced.

These boundaries are architectural rather than a preference for a second backend: the native program should
grow by moving small, typed pieces of production behavior behind shared contracts, while packages with no
scriptc lowering stay behind separate services.
