# Show the name of a connected app's only kind in New

- Date: 2026-12-28
- Area: phase 2's New, and connected apps
- Pull request: on `lush/loam-new-named-kind`, for [#6399](https://github.com/lushly-dev/afd/issues/6399)

- **What changed.** A connected app's type with one kind opens a second list in New, where the kind has another name than the
  type: `Print` with an arrow, then `Poster`. Before, `Print` was one line and made a poster at once. D273 has the rule.
- **What stays one line.** A type with no kinds, one whose only kind has the type's own name, and a type of Loam's own with one
  template, whose name says only how it starts.
- **Search and the Documents page** show the kind's own name. Typing `new` and the type's name in search finds it too. Where two
  kinds there have one name, each says its type as well: `Poster (Print)` and `Poster (Signs)`. A type with several kinds needed
  that already, and a review found it.
- **Size.** No limit changes. The rule is one line in New's own chunk, and the list is the one from D271.
