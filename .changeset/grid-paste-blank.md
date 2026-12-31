---
"@lushly-dev/violet-elements": patch
---

`violet-data-grid` preserves trailing blank rows on copy and paste. Copying a single blank now produces a `cell-paste` change, so applications that treat a blank as a clear can erase an existing value. An empty clipboard still does nothing (#5785).
