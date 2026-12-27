# Documents and automations

Reader: **Author**. Loam apps can contribute document types that open side by side in the shell's editor area (across workspaces and projects) and declare app events that trigger automations.

See the generated [Manifest reference](reference/manifest.md) and [Grants reference](reference/grants.md) for the exact manifest fields and grants (`documents`, `store`, `events`).

## 1. Kit document types (v5, any non-mounted kind)

Manifest version 5 lets **any non-mounted app** (`native`, `view/frame`, or `view/worker`, including builder artifacts) contribute structured documents without writing a custom editor element.

- Request only the `documents` grant.
- Declare `[[ui.documents]]` with `editor = { kit = "text" }` or `editor = { kit = "table" }`.
- For `kit = "table"`, also declare a flat `row_schema` (`type = "object"` with scalar properties, `required`, and `additionalProperties = false`).
- The shell owns persistence and provides `document-create`, `document-content-get`, and `document-content-set` automatically.

Scaffold and validate a worker app with a `kit-table` document type right from the CLI:

<!-- guide-run -->
<!-- guide-expect: "success": true -->
<!-- guide-expect: No refusal, and 0 warnings. -->
```sh
loam app new catalog --kind view --runtime worker --document-type kit-table --dep-spec "link:${LOAM_PACKAGES}/{unit}"
if [ -n "${LOAM_TOOLCHAIN_SETUP:-}" ]; then
  "$LOAM_TOOLCHAIN_SETUP" ./catalog
else
  pnpm --dir ./catalog install --offline
fi
pnpm --dir catalog build
loam app check catalog
```

## 2. Custom document types (`native` or `view`)

When a document needs a custom editor UI, rich selection model, or custom storage layout, declare a full document type:

- Request both `documents` and `store` grants.
- Declare `[app] scope_levels = ["workspace", "project"]`, or `["project"]` alone. Either way a document is made in a project, where the others on it find it.
- Only when a type's documents belong to the workspace, such as a team's handbook, add `scope_levels = ["workspace"]` to that type's `[[ui.documents]]` entry.
- Under `[[ui.documents]]`, provide:
  - `id`, `title`, `icon` (from `ICONS_V1`), `content_schema`, and `content_version = 1`.
  - `instance_commands` (typically `<id>-content-get` and `<id>-content-set`) using `documentContentKey(input.document)` from `@lushly-dev/loam-sdk`.
  - `[ui.documents.editor]` naming the custom element (`element = "<id>-editor"` for native apps, registered in `activate(context)` via `context.registry.define`) or view resource URI.
  - `[ui.documents.binding]` (`model = "command"`, `selection`, `locator`, `conflict = "last-writer-wins"`), reserving the seam for multiplayer collaboration.
  - `[[ui.documents.templates]]` (at least a `blank` template with initial `content`).

Scaffold a complete native document type with `loam app new <id> --kind native --document-type native` to inspect the generated manifest, schemas, editor element, and `document-create` + `replay()` test.

### References and embeds

Documents participate in Loam's cross-app reference graph:

- A document can reference another document across apps by id so users and agents can traverse links without tight coupling between plugins.
- Apps can declare embed surfaces (`embed` in [reference/surfaces.md](reference/surfaces.md)) so one document renders a live read-only preview of another document inside its editor.

## 3. App events and automations

Apps can publish structured domain events that shell automations or other subscribers react to without direct app-to-app imports:

1. **Grant:** add `[[grants]]` with `name = "events"` and a clear `reason`.
2. **Declare triggers and actions:** under `[ui.automations]`, list automatable command names in `actions` (an array of command-name strings, not a table array) and declare emitted events under `[[ui.automations.triggers]]` (`event`, `title`, and flat payload `schema`):

```toml
[ui.automations]
actions = ["tracker-item-add"]

[[ui.automations.triggers]]
event = "item-added"
title = "Item added"
description = "Published when a new item is added."
schema = { type = "object", properties = { name = { type = "string", maxLength = 80 } }, required = ["name"], additionalProperties = false }
```
3. **Publish only inside mutations:** call `ctx.events.publish(name, payload)` inside a state-changing command handler (`effects` other than `["inspect"]`). Never publish events from read-only handlers or background timers so event streams remain deterministic under `replay()`.
4. **Consume and acknowledge:** consumers read pending events with `event-list` and advance their cursor with `event-ack`.
