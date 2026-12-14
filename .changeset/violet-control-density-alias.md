---
"@lushly-dev/violet-elements": minor
---

Add `density` (`"compact" | "natural" | "comfortable"`, default `"natural"`) to `violet-date-picker`, `violet-time-picker`, `violet-date-range-picker`, `violet-file-upload`, and `violet-color-picker`, keeping `size` as a deprecated compatibility alias where explicit `density` takes precedence. Unmarked picker and upload controls no longer reflect `size="natural"` by default and instead follow ambient `--violet-target-size` and pointer density unless `density` or legacy `size` is set. Align `violet-color-swatch`'s `size` attribute and `VioletColorSwatchSize` TypeScript type to the T-shirt scale (`"sm" | "md" | "lg"`, default `"md"`) while preserving CSS visual compatibility for legacy `"compact"`, `"natural"`, and `"comfortable"` markup, and keep discrete T-shirt `size` scales and `violet-card`/`violet-dialog` `padding` unchanged (#2120).
