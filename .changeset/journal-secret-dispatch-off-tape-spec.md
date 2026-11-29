---
"afd-spec": patch
---

Journal: `journal.md` states that the engine keeps every call to a `secret` command off its recording parents' tapes itself, with or without a recorder in its own chain ([#2891](https://github.com/lushly-dev/afd/issues/2891)), and that a parent's tape refuses a read from a secret call nested below it through any source, except a read the runtime cannot attribute (a Python thread without context variables, or TypeScript where `AsyncLocalStorage` is missing or a callback loses its store); that a recorder of the same secret call keeps its tape whole when another recorder in its chain keeps the call off tape; and that a read in a recorded parent's dispatch while a secret call runs inside it reaches no tape and marks that recording `truncated`.
