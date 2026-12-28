# Four faults in how Loam reads and packs an app's files

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6281`, for [#6281](https://github.com/lushly-dev/afd/issues/6281)

- **Pack frontmatter.** After a list item's first property (`- name: query`), a comment or a blank line is skipped, and
  that first property may be a `|` or `>` block. The block's text is what is indented deeper than its key, not than the
  `-`. Both places that read a block share one reader.
- **Route readers.** `ui.route_reader` is refused when any `allOf` branch, or every `anyOf` or `oneOf` branch, of the
  command's input needs something other than `route`. The check reads the schema's shape and never tries a made-up
  route, since a real one may have a pattern.
- **Settings.** `maxLength` counts characters, so an emoji is one, as in the rest of the manifest's checks.
- **`loam app pack`.** A skill's or a built file's path is packed without `./`, a doubled `/` or a trailing `/`, by the
  path resolver `app check` uses. The packed manifest keeps each path as the author wrote it.

Left as it was: the settings form passes `maxLength` to the browser's `maxlength`, which counts UTF-16 units, so typing
there still stops early for text with emoji.
