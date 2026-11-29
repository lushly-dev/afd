---
"@lushly-dev/specimen": patch
---

`panel-walk`'s browser host retries a screenshot once when Chromium refuses the capture with "Unable to capture screenshot" under host load, instead of failing the walk (#2817).
