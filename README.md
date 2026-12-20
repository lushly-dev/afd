# Violet controls and schedule · #2237

Chromium captures of the real Violet Elements rendered with synthetic data. Each comparison shows the base (28d12e768) on the left and the change on the right. Full-resolution PNGs are named before and after, with separate panel views.

| Theme or viewport | Comparison |
| --- | --- |
| Light | [Controls and picker panel](sheet-light.png) |
| Dark | [Controls and picker panel](sheet-dark.png) |
| Custom | [Controls and picker panel](sheet-custom.png) |
| Forced colors | [System colors](sheet-forced.png) |
| 340 CSS pixels | [Narrow layout](sheet-narrow.png) |

Tab focuses the source link. The schedule shows a narrow label across the April grid line and a selected build interval. The disabled controls use a diagonal pattern, with a double inset edge in forced colors. The three rows show compact, natural and comfortable targets (24, 32 and 44 CSS pixels), followed by a dropzone, tab and carousel. The custom theme sets a lavender page, plum accent text, 2 px control corners and 18 px floating corners.

Additional disabled calendar, grid editor, tab, radio and keyboard-focused menu item captures are named before- and after- with the disabled suffix. The forced-colors comparison shows the double Highlight edge during focus and a double GrayText edge on inactive calendar buttons.

The [pointer focus comparison before the final review fix](before-pointer-fix.png) and [after the fix](after-pointer-fix.png) isolates the last change on a focused disabled menu item in forced colors.

## Integrated focus check

In forced colors, a click on disabled listbox padding keeps a double GrayText edge. ArrowDown from Available to Unavailable draws a double Highlight edge with a visible gap.

| Interaction | Before the shared focus fix | After |
|---|---|---|
| Pointer | [Listbox](review-list.png) | [Listbox](fixed-list.png) |
| Keyboard | [File row](review-row.png) | [File row](fixed-row.png) |
