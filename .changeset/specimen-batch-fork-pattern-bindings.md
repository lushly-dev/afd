---
"@lushly-dev/specimen": patch
---

Preserve cumulative `patternBindings` updates when approving or rejecting multiple bound pattern fork cards in a single batch `decision-record` call, and keep rollback to the pre-call config intact on midway write failures (#6755).
