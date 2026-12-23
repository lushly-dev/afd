# The rail's monogram is drawn, not text in the button

- Date: 2026-12-22
- Area: phase 3, identity
- Pull request: on `t3/loam-rail-accessibility`, for [#5591](https://github.com/lushly-dev/afd/issues/5591)

The account button in the rail and the tab bar is named "Account: Bea Adams" and showed `BA` as text, so axe reported
`label-content-name-mismatch` for a name of two words or more. A one-word name gives one letter, which axe skips.

- **`aria-hidden` does not fix it.** The span already had it. axe compares the name with the text a person sees, hidden
  from assistive technology or not.
- **The fix.** The initials are `data-initials` on the span, drawn by `.persona::before`. The attribute is absent with no
  initials, and the person icon shows only then. The button's name is unchanged.
- **Room for it.** The first-paint bundle had 3 bytes of gzip left. The icon's `when` template and two initial values the
  template never needed went, the lazy avatar import is used whole, and two rules joined existing lists. `.end li` so gains
  centring, a gap and resets, which change nothing: it holds one fixed-size button. The ceiling is
  unchanged: 102,325 of 102,330 bytes, 102,327 before.
- **Forced colors, hovered or pressed.** The button then turns `forced-color-adjust` off and pairs `SelectedItemText` with
  `SelectedItem`, but the monogram kept the theme's card fill under that text. In forced colors
  it now has no fill of its own and its ring takes the text's colour (found in review).
- **What axe no longer sees.** It measures contrast on text only, so not on the monogram now. Outside forced colors
  its colours are unchanged.

Verified on 2026-12-22 on Linux in Chromium, by `packages/web/test/browser/identity/avatar.test.ts`: signed out, one word
and two words, each at rest, under forced colors and hovered there.
