---
"@lushly-dev/violet-elements": minor
---

Fix `violet-file-explorer` loading, focus, range selection and disabled folder tree behaviour (#6723):

- Request contents once when the open folder returns to `loaded: false`, and keep retry loads tracked until they finish so closing and reopening does not emit a duplicate `folder-request`.
- Keep focus where the user moved it when an open folder finishes loading while still focusing the first row when focus stays in the explorer.
- Reset stale range-selection anchors when their row is deleted so `Shift+Arrow` and `Shift+click` extend from the focused row (adds `VioletFileExplorer.handleListMouseDown`).
- Pass `disabled` through `FolderNode` (`FolderNode.disabled`) to `violet-tree-item` and guard tree navigation/expansion so disabled folders cannot be chosen or opened by pointer or keyboard.
- Deduplicate uploaded rows in the `HostActions` story.
