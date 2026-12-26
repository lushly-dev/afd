---
"@lushly-dev/afd-server": patch
---

Defer per-call timeout `AbortController`/`AbortSignal.any` creation and approval admission record allocation until first needed, and snapshot command admission declarations once at registration time (#5986).
