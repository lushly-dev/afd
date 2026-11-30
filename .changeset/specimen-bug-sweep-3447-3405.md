---
"@lushly-dev/specimen": patch
---

A delegated fill now skips non-editable `[contenteditable]` elements (such as `contenteditable="false"`) and reads `ElementInternals.ariaReadOnly` from the accessibility tree so filling a read-only `delegatesFocus` host waits until it becomes editable. Authoring-time `pattern.json` readers (`patterns`, `pattern-fork`, and virtual keep-waiver `cards`) now reject `__proto__` map keys as invalid identifiers at their entry without leaking any NUL sentinel into reported paths or messages.
