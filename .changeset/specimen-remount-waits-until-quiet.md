---
"@lushly-dev/specimen": patch
---

A pack's remount check now waits for what the remounted markup shows to stop changing (images still loading, and changes to it or its shadow roots over successive frames, up to 2 s) before it captures, so an example whose state changes after an async event, such as violet-image's fallback after its image fails, is no longer left out on a slow machine (#4035).

The bench shell's budget moves from 70,000 to 71,500 bytes for this wait: the fixtures' shell went from 69,490 to 70,771 bytes.
