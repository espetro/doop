# MCP tool parity evidence

Generated from the upstream inventory in `docs/native-parity/03-mcp-parity.md` and the native registry in `server/native/app.ts`.

| Tool                    | Native status | Notes                                                                                  |
| ----------------------- | ------------- | -------------------------------------------------------------------------------------- |
| `append_frame_html`     | missing:      | not yet implemented                                                                    |
| `create_canvas`         | native:       | implemented in native registry                                                         |
| `create_canvas_page`    | missing:      | not yet implemented                                                                    |
| `create_frame`          | missing:      | not yet implemented                                                                    |
| `create_tokens`         | native:       | implemented in native registry                                                         |
| `delete_frame`          | missing:      | not yet implemented                                                                    |
| `edit_frame_html`       | missing:      | not yet implemented                                                                    |
| `export_frame`          | native:       | implemented in native registry                                                         |
| `export_layer`          | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `finish_repo_card`      | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `generate_image`        | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `get_canvas`            | native:       | implemented in native registry                                                         |
| `get_comments`          | native:       | implemented in native registry                                                         |
| `get_component_preview` | native:       | implemented in native registry                                                         |
| `get_feedback`          | native:       | implemented in native registry                                                         |
| `get_frame`             | missing:      | not yet implemented                                                                    |
| `get_frame_screenshot`  | native:       | implemented in native registry                                                         |
| `get_guide`             | native:       | implemented in native registry                                                         |
| `get_guidelines`        | missing:      | not yet implemented                                                                    |
| `get_profile`           | native:       | implemented in native registry                                                         |
| `get_prototype`         | missing:      | not yet implemented                                                                    |
| `get_reference`         | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `get_tokens`            | native:       | implemented in native registry                                                         |
| `import_webpage`        | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `inspect_frame`         | native:       | implemented in native registry                                                         |
| `list_backgrounds`      | missing:      | not yet implemented                                                                    |
| `list_canvases`         | native:       | implemented in native registry                                                         |
| `list_frame_versions`   | missing:      | not yet implemented                                                                    |
| `list_guidelines`       | missing:      | not yet implemented                                                                    |
| `read_repo_files`       | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `reply_to_comment`      | native:       | implemented in native registry                                                         |
| `report_issue`          | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `resolve_comment`       | missing:      | not yet implemented                                                                    |
| `restore_frame_version` | missing:      | not yet implemented                                                                    |
| `save_decision`         | missing:      | not yet implemented                                                                    |
| `search_icons`          | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `search_images`         | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `search_inspiration`    | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `search_logos`          | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `set_canvas_pages`      | missing:      | not yet implemented                                                                    |
| `set_frame_approval`    | missing:      | not yet implemented                                                                    |
| `set_frame_html`        | missing:      | not yet implemented                                                                    |
| `set_guidelines`        | missing:      | not yet implemented                                                                    |
| `set_page_background`   | missing:      | not yet implemented                                                                    |
| `set_prototype_start`   | missing:      | not yet implemented                                                                    |
| `set_status`            | native:       | implemented in native registry                                                         |
| `set_token_themes`      | missing:      | not yet implemented                                                                    |
| `set_tokens`            | native:       | implemented in native registry                                                         |
| `share_feedback`        | missing:      | not yet implemented                                                                    |
| `take_repo_cards`       | deferred:     | external-service/repository tool; must return structured unsupported until implemented |
| `update_canvas`         | missing:      | not yet implemented                                                                    |
| `update_frame`          | missing:      | not yet implemented                                                                    |
| `upload_asset`          | native:       | implemented in native registry                                                         |
| `upload_font`           | missing:      | not yet implemented                                                                    |
| `view_website.`         | missing:      | not yet implemented                                                                    |
| `create_component`      | native:       | implemented in native registry                                                         |
| `create_components`     | missing:      | not yet implemented                                                                    |
| `delete_component`      | missing:      | not yet implemented                                                                    |
| ``                      | missing:      | not yet implemented                                                                    |

`native:` rows name presence in the registry, not yet full schema fidelity. Schema snapshots and Tier 1-3 behavior coverage are still required by plan 03.
