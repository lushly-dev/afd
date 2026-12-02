# A marker reader that follows no syntax

- Date: 2026-12-02
- Area: the components plugin
- Follows: [#2825](https://github.com/lushly-dev/afd/issues/2825), done in [#3872](https://github.com/lushly-dev/afd/pull/3872); this change is [#3886](https://github.com/lushly-dev/afd/pull/3886)

Two sessions built #2825 at once. #3872 landed, and this is what the other one did better. The reader of #3872 followed
start tags, quotes and expressions, so it silently missed marked regions on elements with a non-ASCII name, after a
`<!--` in a script, and in a script's escaped string or a JSX literal. `copies::extract_from_source` now finds each
marker by its own text and tokenizes nothing around it.

- A marker quoted in prose or in another attribute's value, or on a commented-out region, is now listed. An entry too
  many is seen; a missed region is not. Amendment A31.5 has the rule.
- `components-check`'s fixed `note` said that only tag and attribute names were compared. With copies listed it now says
  that marked revisions were compared too, and the regions' markup was not.
