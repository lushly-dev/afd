---
'@lushly-dev/violet-core': patch
---

`MemoryDatabase` no longer slows every later promise on Node 22 a little more with each database that has run a transaction. Each database used to make its own `AsyncLocalStorage`, and before Node 24 a store stays active after its first transaction, so a process that used many in-memory databases, as test suites do, ran ever slower. Every `MemoryDatabase` now keeps its transaction frames in one shared store, created on first use; transactions on several databases still nest and run side by side as before (#6054).
