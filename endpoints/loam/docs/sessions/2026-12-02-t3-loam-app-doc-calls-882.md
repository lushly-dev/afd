# Cross-app document lifecycle calls under `calls` (#882)

- Date: 2026-12-02
- Area: every other area
- Pull request: [#3795](https://github.com/lushly-dev/afd/pull/3795), on `t3/apps-drive-plugin-documents`

Implemented [#882](https://github.com/lushly-dev/afd/issues/882) (D82 amendment), letting apps
create and drive other plugins' documents under `calls`:

- **Manifest v4 (`@lushly-dev/loam-manifest`):** Extended `$defs.call` with optional `documents`
  (`{ type, actions }[]`, version-4 key `/calls/*/documents`), made `commands` optional when
  `documents` is present (requiring at least one), enforced ownership (`type === call.app ||
  type.startsWith(call.app + '-')`) and uniqueness per entry, added callee opt-in
  `ui.documents[].expose = { apps: boolean | DocumentAction[] }` (version-4 key
  `/ui/documents/*/expose`, fail-closed default), and regenerated types, admitted keys, and
  standalone validators.
- **Kernel (`@lushly-dev/loam-kernel`):** Added `src/apps/document-calls.ts` in the `apps` chunk
  (keeping `late`, `late-documents`, `late-copilot`, `late-settings`, and `kernel` within their
  post-D115 ceilings with zero raises). Kept all six shell document mutations (`document-create`,
  `document-rename`, `document-update`, `document-move`, `document-trash`, `document-restore`) out
  of `port-callable.ts`, routing them through `appsCall` (`interface: 'apps'`) with zero-oracle
  `CALL_NOT_GRANTED`, exact scope and `recent` confinement (`SCOPE_NOT_GRANTED`, suppressed New
  recents), nested/embed refusal after admission, sandboxed view-frame refusal, inactive-caller
  confirmations (`ciface: 'apps'`) with live grant re-verification, L2 taint lowering, and
  `replayKernel` parity.
- **Docs:** Recorded the D82 amendment in `endpoints/loam/docs/decisions.md` and
  `endpoints/loam/docs/phases/2-documents/spec.md`, and updated `endpoints/loam/docs/STATUS.md`.
