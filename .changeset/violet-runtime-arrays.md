---
"@lushly-dev/violet-runtime": patch
---

Preloaded token sources now keep layered shadows, font lists and other flat arrays readable alongside scalar tokens. Inline styles and adopted stylesheets skip array values with a warning naming the token (#6540).
