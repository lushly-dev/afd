---
"@lushly-dev/afd-core": minor
"@lushly-dev/afd-server": patch
---

Hosts that bundle the server with code splitting can leave the batch, pipeline and stream runners out of the first page ([#6301](https://github.com/lushly-dev/afd/issues/6301)). The first command can start after the call returns. Await the result before relying on its effects. A stream loads its runner on the first read.

If a browser cannot load a split runner chunk, the direct registry call rejects before any command runs. The core batch and pipeline executors accept an optional start time so the server can count module loading against the original deadline.
