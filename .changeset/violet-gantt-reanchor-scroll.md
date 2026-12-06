---
"@lushly-dev/violet-elements": patch
---

`violet-gantt` no longer shows an empty chart after a viewport change while scrolled right. A scale change keeps the leading visible date in view (#4016), and a same-scale range that shrinks, as `fitItems()` does, leaves the scroll position inside the narrower chart (#4017).
