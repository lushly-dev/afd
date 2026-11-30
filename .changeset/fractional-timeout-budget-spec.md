---
"afd-spec": patch
---

Behaviour change: none in any implementation. The two cases in [`vectors/batch-controls.json`](./vectors/batch-controls.json) that show a fractional timeout is accepted, "a fractional batch timeout is accepted" and "a fractional pipeline timeout is accepted", now give their one `work-run` call 999.5 ms instead of 20.5 ms ([#3650](https://github.com/lushly-dev/afd/issues/3650)). TypeScript, Rust and C++ run these cases on a virtual clock, but Python's loader runs them in real time, where a slow CI runner had let 20.5 ms expire before the call returned. Under a second, the value still catches a timeout converted to whole seconds by truncation.
