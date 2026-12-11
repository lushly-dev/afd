---
"@lushly-dev/afd-auth": patch
---

Use the Web Locks API (`navigator.locks.request`) in `SessionSync.acquireRefreshLockAsync()` where available for atomic cross-tab refresh locking, keeping the `localStorage` lock as fallback when Web Locks is unavailable or denied. Note that synchronous `acquireRefreshLock()` remains `localStorage`-only and does not mutually exclude a Web Locks holder.

