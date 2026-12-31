---
"@lushly-dev/violet-runtime": patch
---

Toggling twice during a theme transition returns to the original theme.
Following the system theme now applies a saved preference even when the page loaded a different theme.
Reloading tokens removes obsolete inline properties and restores any prior page values.
