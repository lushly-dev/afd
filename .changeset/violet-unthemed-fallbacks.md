---
"@lushly-dev/violet-elements": patch
---

An open `violet-tooltip` can be read on a page with no Violet theme. Its text was drawn light on a light surface, at a contrast of 1.07 to 1. The `success`, `warning` and `danger` tones of `violet-text` show their colours there, where they were drawn as ordinary text. Five other parts now also draw the light theme's colours: a selected `violet-tree-item` row, the selected `violet-segment`, a filled or hovered `violet-tab`, a `violet-chat-suggestions` chip and a read-only field. Pages with a complete theme look the same; a theme that leaves out one of these tokens now gets its light value.
