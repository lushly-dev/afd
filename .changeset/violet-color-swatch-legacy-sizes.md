---
"@lushly-dev/violet-elements": patch
---

`VioletColorSwatchSize` keeps accepting the deprecated `"compact"`, `"natural"` and `"comfortable"` alongside the new `"sm" | "md" | "lg"`, so TypeScript code that sets the old names keeps compiling. They render as `sm`, `md` and `lg`, read back and reflect as written, and the default is `"md"`; other values are type errors. Use `sm`, `md` and `lg` in new code (#5311).
