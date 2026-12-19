---
"@lushly-dev/violet-elements": patch
---

`violet-data-grid` no longer lets the second click of a double click act on the editor its first click opened. A click on a picker cell opens the editor under the pointer, so the second press landed on the picker's trigger and opened its panel, moving focus to the search field. The grid now keeps the later clicks of that gesture from the editor, so a double click leaves the trigger focused and the panel closed, as F2 does. The same holds for the attachment editor's trigger and the rating editor, where the second click used to set the star under the pointer. A new click still acts on the editor. A native `select` editor, which opens on the press rather than the click, is unchanged (#5418).
