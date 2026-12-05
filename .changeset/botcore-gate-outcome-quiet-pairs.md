---
"lushly-botcore": patch
---

### Fixed

- **The hourly job no longer leaves a gate outcome collection that is reading its record or building pairs** (#4199). The job stops counting on a collection that says nothing for 300 seconds. A collection said something before each request to GitHub, but not while it read a large record, found each run's checks, built its pairs or ran git for them, and on a busy repository those stretches together took longer than that, so no hourly collection finished. Each of them now says it is working every few seconds, and every git command it runs says so first. A collection that goes quiet is still left.
