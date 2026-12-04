---
"afd-rust": patch
---

### Fixed

- **A `tools/call` fits a 1 MiB stack again in a debug build** ([#3992](https://github.com/lushly-dev/afd/issues/3992)): `McpServer`'s request handlers held each request's future inline inside their lifecycle-guard wrapper, so a handler's future and every frame polling it grew by that much (`call_tool`'s to about 23 KiB), and a stdio session on a Windows debug build, whose main thread has a 1 MiB stack (#2309), overflowed. Every handler now passes its request's future boxed to the guard, so each handler's future stays under 1.2 KiB.
