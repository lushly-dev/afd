---
"afd-python": patch
---

### Fixed

- **An SSE handoff message that holds U+2028, U+2029 or U+0085 arrives whole** ([#5696](https://github.com/lushly-dev/afd/issues/5696)). The handoff connection ended a line at these characters, so `on_message` got the text before the first one as a plain string and the rest was lost. Lines now end only at CR, LF or CRLF, as the event-stream format says.
