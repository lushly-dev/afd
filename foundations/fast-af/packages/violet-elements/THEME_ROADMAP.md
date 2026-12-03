# Violet Theme Roadmap

This file tracks the Violet runtime theming work so the next steps stay
explicit for both humans and agents.

## Current Direction

Violet is moving toward:

- registry-driven tokens as source of truth
- a generated runtime token layer installed once per app/docs shell
- optional scoped theme hosts for subtree overrides
- no required provider wrapper for ordinary component usage

## Completed

- semantic token registry remains the source of truth
- generated runtime theme module exists
- the story preview (`specimen/preview.ts`) installs the shared runtime theme once at the shell
- validation now checks the generated runtime theme artifact
- scoped root mechanism exists via `data-violet-theme-root`
- optional `violet-theme` host exists as the first scoped wrapper
- generated light and dark runtime theme presets now exist
- the story preview's theme toolbar switches Violet runtime theme presets (Specimen replaced Storybook)
- shared token-default style modules now cover the button/icon-button family
- shared token-default style modules now cover the text-field/text-area family
- checkbox now builds on the shared field-token defaults
- direct Vitest coverage now verifies runtime theme install and scoped root behavior
- `tokens/interface.json` publishes every custom property the components read, with its type, and a spec fails on drift
- `font.family.body` and `font.family.mono` are interface tokens; no component hard-codes a typeface
- a product installs its own complete theme set as data (`installVioletThemeSet`), with its own preset names, in place of the built-in default, which is AFD's, shared with Loam

## Next

- reduce the remaining duplicated component fallback values in components that
  still diverge more, especially checkbox and data-grid
- document CDN usage with explicit examples
- document app-shell usage in the main repo docs, not only package README
- verify `display: contents` is the right long-term host behavior for `violet-theme`

## Later

- expose AFD-friendly theme commands for inspect/apply/diff flows
- support scoped token patching on `violet-theme` instead of only the base runtime theme
- evaluate whether runtime theme output should also emit a plain CSS artifact for non-JS delivery
