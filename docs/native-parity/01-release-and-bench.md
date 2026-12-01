# Plan 01 — Release pipeline + CI benchmark

Smallest slice. Produces the stats evidence for the parity claim and a tagged prerelease that
installs the web client. Do this first.

## Current state (already shipped)

- `.github/workflows/native-release.yml` triggers on `native-v*` tags, builds on `macos-15` and
  `ubuntu-24.04` with `bun run build` + `build:cli:native` + `build:native`, and since `129410d6`
  bundles `doopd`, `doop` and `app-root/` (web assets, sourcemaps stripped) into
  `doop-native-<version>-<platform>.tar.gz` plus `SHA256SUMS`, published as a prerelease.
- `scripts/bench-native-vs-main.mjs` compares a native binary against a stable upstream checkout.
  It is Linux-only (reads `/proc`, `getconf CLK_TCK`).

## Tasks

1. **Add `.github/workflows/native-bench.yml`** (new file), trigger `push` to `beta/native-cli` and
   `workflow_dispatch`:
   - `runs-on: ubuntu-24.04`, `actions/checkout@v4` twice: this repo (path `fork`) and
     `doop-design/doop` `main` (path `upstream-main`, public repo, no token needed).
   - Use `./.github/actions/setup` for bun/node on the fork checkout; run `bun install` in
     `upstream-main` too (the bench spawns `node server/index.ts` there and imports
     `server/db/index.ts` for seeding).
   - Install scriptc (`bun install --global --trust scriptc@0.4.17`, add `$HOME/.bun/bin` to
     `GITHUB_PATH`), then `bun run build:native` in the fork to produce `public/native/doopd`.
   - Run: `node scripts/bench-native-vs-main.mjs --main-repo upstream-main --native-bin
public/native/doopd --out bench-results --duration-ms 8000 --concurrency 16`.
   - Upload `bench-results/` via `actions/upload-artifact@v4`.
   - Optional but preferred: append the Markdown summary table to the job summary
     (`$GITHUB_STEP_SUMMARY`) so numbers are visible without downloading artifacts.
2. **Validate the bench locally first** if possible: it needs Linux. Use the ubuntu CI run as the
   first validation; if it fails, fix the script (it was written but never run in CI). Watch for:
   upstream `server/index.ts` boot requirements (env defaults, pglite path inside the scratch cwd),
   port collisions (it uses 4820+, 4890, 4891), and the `doop-agent` header contract.
3. **Tag `native-v0.2.0-beta.1`** on `beta/native-cli` after the bench workflow and any fixes are
   merged. Watch both workflows; confirm the prerelease has both tarballs + `SHA256SUMS` and that
   each tarball contains `doopd`, `doop`, `app-root/dist`, `app-root/public/cli/doop.mjs`.
4. **Install-from-release verification** (do it on a clean machine or a temp `$HOME`):
   download the macOS arm64 tarball, extract, run the binaries from the extracted layout
   (`doopd` expects `dist/` and `public/` next to its cwd — see `server/native/app.ts` SPA fallback
   and `/cli/doop` routes; the release layout already matches), then check
   `curl -k https://<host>/healthz` and `/` returns the SPA HTML.
   Document the exact install commands in `docs/scriptc-native.md` (run section) and in the release
   notes template.
5. **Record the numbers** in `docs/native-parity/evidence/bench-<date>.md`: startup cold/warm,
   package size (tarball + unpacked), throughput, p50/p95/p99, average/peak RSS for both
   `production` and `native`. This file is the evidence behind the "better stats" claim.

## Acceptance criteria

- Bench workflow green on `beta/native-cli` with artifacts containing JSON + Markdown.
- `native-v0.2.0-beta.1` prerelease published with web assets inside the tarballs.
- Clean-install check passes: extracted tarball serves the webapp at `/` and `/healthz`.
- Evidence file committed with the comparison table.

## Notes for the agent

- The bench's load scenarios hit `/healthz`, `/mcp` (`get_profile`),
  `/api/v1/frames/:id/html` (raw and `?form=rendered`) and frame screenshot paths — all already
  implemented natively, so no parity work is required for the bench itself.
- Do not change `scripts/bench-native-vs-main.mjs` semantics (metrics definitions) without updating
  the evidence doc; comparability across runs matters.
