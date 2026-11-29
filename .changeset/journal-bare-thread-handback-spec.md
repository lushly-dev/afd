---
"afd-spec": patch
---

`spec/journal.md` explicitly records as an accepted Python exception that a secret call handed back from a bare thread with no context variables to its parent's own loop (`loop.run_in_executor` followed by `asyncio.run_coroutine_threadsafe`) cannot be told apart from a concurrent sibling on that loop ([#3171](https://github.com/lushly-dev/afd/issues/3171)); callers that hop to a thread and hand a nested call back must carry context variables with `asyncio.to_thread` or `contextvars.copy_context().run` to keep the parent's ancestry.
