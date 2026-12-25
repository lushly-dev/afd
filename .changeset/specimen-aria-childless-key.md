---
"@lushly-dev/specimen": patch
---

An ARIA snapshot now quotes an element that has a name and no children, such as a button named `Plan: Garden`, when YAML would misread its line, as Playwright does. Snapshots with such names differ from those taken before (#5705).
