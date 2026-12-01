# MCP tool evidence

Generated from upstream `server/mcp.ts` + `server/componentTools.ts` and native `server/native/app.ts`. Upstream inventory: 69 tools; native inventory: 69 tools.

- Implemented native handlers: 47
- Explicit structured `unsupported` handlers: 22
- Tools with copied/typed input schemas: 26; the rest currently expose a generic object schema.

| Tool                        | Native status          | Typed input schema |
| --------------------------- | ---------------------- | ------------------ |
| `append_frame_html`         | implemented            | yes                |
| `create_canvas`             | implemented            | generic            |
| `create_canvas_page`        | implemented            | yes                |
| `create_component`          | implemented            | generic            |
| `create_components`         | implemented            | yes                |
| `create_frame`              | implemented            | yes                |
| `create_tokens`             | implemented            | generic            |
| `delete_component`          | implemented            | yes                |
| `delete_frame`              | implemented            | yes                |
| `edit_frame_html`           | implemented            | yes                |
| `export_frame`              | implemented            | generic            |
| `export_layer`              | explicit `unsupported` | generic            |
| `finish_repo_card`          | explicit `unsupported` | generic            |
| `generate_image`            | explicit `unsupported` | generic            |
| `get_canvas`                | implemented            | generic            |
| `get_comments`              | implemented            | generic            |
| `get_component`             | implemented            | generic            |
| `get_component_preview`     | implemented            | generic            |
| `get_feedback`              | implemented            | generic            |
| `get_frame`                 | implemented            | yes                |
| `get_frame_screenshot`      | implemented            | generic            |
| `get_guide`                 | implemented            | generic            |
| `get_guidelines`            | implemented            | yes                |
| `get_profile`               | implemented            | generic            |
| `get_prototype`             | implemented            | yes                |
| `get_reference`             | explicit `unsupported` | generic            |
| `get_tokens`                | implemented            | generic            |
| `import_component`          | implemented            | yes                |
| `import_webpage`            | explicit `unsupported` | generic            |
| `insert_instance`           | implemented            | yes                |
| `inspect_frame`             | implemented            | generic            |
| `list_backgrounds`          | explicit `unsupported` | generic            |
| `list_canvases`             | implemented            | generic            |
| `list_components`           | implemented            | generic            |
| `list_frame_versions`       | implemented            | yes                |
| `list_guidelines`           | implemented            | yes                |
| `publish_library`           | explicit `unsupported` | generic            |
| `read_repo_files`           | explicit `unsupported` | generic            |
| `reply_to_comment`          | implemented            | generic            |
| `report_issue`              | explicit `unsupported` | generic            |
| `resolve_comment`           | implemented            | yes                |
| `restore_component`         | explicit `unsupported` | generic            |
| `restore_component_version` | explicit `unsupported` | generic            |
| `restore_frame_version`     | implemented            | yes                |
| `save_decision`             | implemented            | yes                |
| `search_icons`              | explicit `unsupported` | generic            |
| `search_images`             | explicit `unsupported` | generic            |
| `search_inspiration`        | explicit `unsupported` | generic            |
| `search_logos`              | explicit `unsupported` | generic            |
| `set_canvas_pages`          | implemented            | yes                |
| `set_frame_approval`        | implemented            | yes                |
| `set_frame_html`            | implemented            | yes                |
| `set_guidelines`            | implemented            | yes                |
| `set_page_background`       | implemented            | yes                |
| `set_prototype_start`       | implemented            | yes                |
| `set_status`                | implemented            | generic            |
| `set_token_themes`          | implemented            | yes                |
| `set_tokens`                | implemented            | generic            |
| `share_feedback`            | explicit `unsupported` | generic            |
| `sync_component`            | explicit `unsupported` | generic            |
| `take_repo_cards`           | explicit `unsupported` | generic            |
| `update_canvas`             | implemented            | yes                |
| `update_component`          | implemented            | generic            |
| `update_frame`              | implemented            | yes                |
| `update_instances`          | explicit `unsupported` | generic            |
| `update_library_everywhere` | explicit `unsupported` | generic            |
| `upload_asset`              | implemented            | generic            |
| `upload_font`               | explicit `unsupported` | generic            |
| `view_website`              | explicit `unsupported` | generic            |

Never silently fake external/media/service data: unavailable upstream-backed capabilities return `{ unsupported: true, tool, reason }` so agents can fall back explicitly. Load-bearing canvas, frame, token, comment, page, approval and local component operations are implemented against the native SQLite store.
