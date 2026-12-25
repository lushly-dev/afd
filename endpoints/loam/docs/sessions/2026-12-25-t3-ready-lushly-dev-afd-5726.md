# The console sends an optional object it loaded, whatever its values

- Date: 2026-12-25
- Area: phase 5, bus, copilot and mounted servers
- Pull request: from `t3/ready-lushly-dev-afd-5726`

"Load into form" and the switch from JSON to the form dropped an optional object whose values equal the ones the form
starts with, such as a filter on the first choice of its list. The form showed the filter and the command ran without it.

- **A loaded object is marked, and a marked object is sent.** `valuesFromInput` marks each object the input held, and
  `readForm` sends it. The marks are beside the values (a `WeakSet`), so the values keep their shape.
- **The view carries the mark.** Its controls build a new object at each read, so a mark in the model alone never
  reached `readForm` from the real console.
- **Clearing a loaded object until its controls show nothing leaves it out.** One that still shows a value, such as a
  required choice, a required checkbox or a default, stays, and the JSON editor takes it out. An object nobody loaded or
  touched is left out. One that was loaded empty is sent.
- **Limit, older than this:** the form refuses an empty required list or text, even where the schema takes one. A loaded
  object that holds one is now refused in the form, where before it was dropped, and the JSON editor sends it.

Fixes [#5726](https://github.com/lushly-dev/afd/issues/5726). Verified on 2026-12-25 on Linux by `packages/console/src/form-load.test.ts` and, in Chromium,
`packages/web/test/browser/apps/console.test.ts`, whose new case fails with the view's change taken out.
