---
"afd-python": patch
---

### Fixed

- **Skill frontmatter drops a byte order mark outside the document** ([`spec/mcp-resources.md`](https://github.com/lushly-dev/afd/blob/main/spec/mcp-resources.md), S2, [#4046](https://github.com/lushly-dev/afd/issues/4046)): one at the start of a line before the first content (`# c` then `﻿a: b` reads `{"a": "b"}`, not `{"﻿a": "b"}`) or after a `...` line (no longer refused) is dropped, as YAML 1.2 allows and the TypeScript, Rust and C++ readers do.
- **The journal's context digest names an `approval` or `timeout` held in `extra`** ([`spec/journal.md`](https://github.com/lushly-dev/afd/blob/main/spec/journal.md#context-digest-no-secrets), [#3169](https://github.com/lushly-dev/afd/issues/3169)): when the context's own member is unset, an `extra` key of that name with a value enters `keys`, as it does in the other three languages, instead of being hidden by the member's `None`.
