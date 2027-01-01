# violet-data-grid active cell ring (#6510)

Chromium captures on synthetic rows: before (base) on the left, after on the right.

- `6510-light.png`, `6510-dark.png`, `6510-forced.png`: a sticky header the host raises above the rows, keyboard focus, editing, a range and the checkbox column. Forced colors are emulated.
- `6510-edges.png`: a row scrolled under the header, the last compact cell and a virtualized grid. The ring drawn over an unraised header was there before this change.
- `6510-compact-descenders.png`: compact text with descenders, after only.
- `6510-picker.png`: a focused multi picker.
