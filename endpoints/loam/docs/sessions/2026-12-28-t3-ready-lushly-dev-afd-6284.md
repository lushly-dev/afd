# A rate refusal ends a resync, and a comment keeps its value (#6284)

- Date: 2026-12-28
- Area: phase 7, builder
- Pull request: on `t3/ready-lushly-dev-afd-6284`, closes [#6284](https://github.com/lushly-dev/afd/issues/6284)

When a part of a resync was refused for `rate`, the renderer kept the unfinished resync, although the expected `seq`
had moved on and it could no longer finish. The next batch then refused the earlier part with `batch`. `receive` in
`renderer.ts` now clears the resync before the `rate` refusal, as the `limit` branch does. The refusal is unchanged.

`minifyCssTemplatesInSource` removed both ends of a comment with a `${...}` inside it and left the `${...}`, so a
commented-out value became live CSS. Such a comment now stays as written. Its text between two values stays too, since
two values joined together could form a `*/`. Comments without a `${...}` are still removed.

`bootstrap.js` is 19,163 of 19,400 bytes, and no ceiling was raised.

Verified on 2026-12-28 by one case in `renderer.test.ts` (in Chromium and Firefox) and four in
`minify-css-templates.test.ts`, each seen to fail before the fix.
