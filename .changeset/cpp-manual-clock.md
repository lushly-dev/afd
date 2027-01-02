---
"afd-cpp": patch
---

### Fixed

- **`ManualClock`** now truncates the net advance since the last wall time reset to whole milliseconds. Two half-millisecond advances now move wall time by one millisecond (#6807).
