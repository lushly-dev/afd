---
"@lushly-dev/afd-core": minor
---

Add the `./internal/timer` entry, exporting `MAX_TIMER_MS` and `clampTimerDelay`, so AFD packages share one helper to clamp `setTimeout` delays to the 32-bit signed millisecond ceiling (#6070).
