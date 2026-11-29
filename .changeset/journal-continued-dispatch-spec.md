---
"afd-spec": patch
---

Journal: `journal.md` states that a secret call started where an implementation cannot tell whose dispatch it runs in (Python, on a thread without context variables) counts as nested in every call running on the context ([#3096](https://github.com/lushly-dev/afd/issues/3096)), and that a recorder in another engine that serves a call by running it again in its own chain keeps its tape whole when that engine says it continues the call ([#3095](https://github.com/lushly-dev/afd/issues/3095)).
