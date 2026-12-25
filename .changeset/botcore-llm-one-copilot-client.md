---
"lushly-botcore": patch
---

### Fixed

- **`botcore-llm` starts one Copilot client when several calls ask for the first one at once** (lushly-dev/afd#5737). Each call used to start its own runtime, and `CopilotClientManager.shutdown()` stopped only the last. Later calls now wait for the first start, and `shutdown()` waits for a start in progress and stops that client.
