# Plan 03 — MCP tool parity

Bring the native MCP server (`/mcp` in `server/native/app.ts`) to feature parity with upstream
stable's canvas MCP server, so agents get the same capabilities against `doopd` as against the
cloud.

## Current state

- Native registry: `tools` object in `server/native/app.ts` (~line 542+), 21 tools, dispatched by
  `rpcResult` (`tools/list`, `tools/call`). Auth: `Authorization: Bearer` agent key
  (`authOf`), loopback dev key `dpk_dev_local` when `DOOP_NATIVE_DEV_KEY`/`DOOP_API_KEY` is set.
- Upstream: `server/mcp.ts` (2883 lines, 56 `registerTool` calls) + `server/componentTools.ts`
  (~14 component tools) + `server/agentToolShapes.ts` (shared schemas) +
  `server/sharedToolHandlers.ts`. Server name `doop-canvas`.

## Upstream canvas tool inventory (56, from `server/mcp.ts`)

append_frame_html, create_canvas, create_canvas_page, create_frame, create_tokens, delete_frame,
edit_frame_html, export_frame, export_layer, finish_repo_card, generate_image, get_canvas,
get_comments, get_component_preview, get_feedback, get_frame, get_frame_screenshot, get_guide,
get_guidelines, get_profile, get_prototype, get_reference, get_tokens, import_webpage, inspect_frame,
list_backgrounds, list_canvases, list_frame_versions, list_guidelines, read_repo_files,
reply_to_comment, report_issue, resolve_comment, restore_frame_version, save_decision,
search_icons, search_images, search_inspiration, search_logos, set_canvas_pages, set_frame_approval,
set_frame_html, set_guidelines, set_page_background, set_prototype_start, set_status,
set_token_themes, set_tokens, share_feedback, take_repo_cards, update_canvas, update_frame,
upload_asset, upload_font, view_website.

Component tools (`server/componentTools.ts`): create_component, create_components, delete_component,
get_component, import_component, insert_instance, list_components, publish_library,
restore_component, restore_component_version, sync_component, update_component, update_instances,
update_library_everywhere (verify exact names from source).

## Tasks

1. **Diff table first.** For every upstream tool, record: name, input schema (from
   `agentToolShapes.ts` / `registerTool` args), output shape, upstream handler location, native
   status (`native`, `partial`, `missing`). Commit as
   `docs/native-parity/evidence/mcp-tools.md`. Native already covers a subset (create_canvas,
   get_canvas, get_frame_screenshot, export_frame, get_component_preview, inspect_frame, get_profile,
   get_tokens, create_tokens, get_comments, get_feedback, get_guide, ... — enumerate exactly via
   `tools/list` against a running `doopd`).
2. **Port by dependency order**, reusing native modules (`db.ts`, `render.ts`, `ws.ts`):
   - Tier 1 (data plane, no new infra): get_frame, get_canvas/list_canvases, create_frame,
     update_frame, delete_frame, append_frame_html, edit_frame_html, set_frame_html,
     list_frame_versions, restore_frame_version, set_frame_approval, update_canvas,
     create_canvas_page, set_canvas_pages, set_status.
   - Tier 2 (content features): comments (reply_to_comment, resolve_comment), feedback
     (share_feedback), guidelines (get/set/list_guidelines, save_decision, get_guide), tokens
     (get/set/create/set_token_themes), backgrounds (list/set_page_background), fonts
     (upload_font), assets (upload_asset).
   - Tier 3 (components): the componentTools set against the native `components` storage —
     check how native `get_component_preview` models components (`canvas.components` in db.ts)
     and extend that model rather than inventing a second one.
   - Tier 4 (external/media): search_icons, search_images, search_inspiration, search_logos,
     generate_image, view_website, import_webpage, get_reference, read_repo_files,
     finish_repo_card, take_repo_cards, get_prototype, set_prototype_start, export_layer,
     report_issue. Several of these call external services in upstream (search providers, image
     gen, repo access). For each: either implement against the same upstream service contract with
     native HTTP, or return a structured `unsupported` result and mark `deferred:` in the evidence
     doc. Do not silently stub with fake data.
3. **Schema fidelity.** Copy upstream input/output schemas from `agentToolShapes.ts` so agent
   clients see identical tool shapes; native `inputSchema` currently returns
   `{type:'object', additionalProperties:true}` — tighten per tool as you port it.
4. **Realtime hooks.** Where upstream tools emit canvas events (frame edits, agent status) that the
   webapp's WS room consumes, emit the equivalent native WS messages (coordinate with plan 02
   Step 3; land WS message types first if both plans run in parallel).

## Acceptance criteria

- `tools/list` against native `doopd` returns every Tier 1-3 tool with upstream-compatible schemas;
  Tier 4 tools either work or return explicit `unsupported` with a reason.
- The bench MCP scenarios (`get_profile`, canvas/frame create) still pass; extend
  `scripts/test-native-e2e.mjs` with a `tools/list` snapshot test so tool drift is caught.
- `docs/native-parity/evidence/mcp-tools.md` has no `missing:` rows left except documented
  `deferred:` external-service tools.
