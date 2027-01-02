---
"afd-rust": patch
---

### Fixed

- **`CancellationSignal::cancelled`** unregisters a dropped wait and drops any replaced waker outside the lock, so abandoned waits release their task waker references while live waiters still wake on cancellation ([#6806](https://github.com/lushly-dev/afd/issues/6806)).
