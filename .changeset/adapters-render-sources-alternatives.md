---
"@lushly-dev/afd-adapters": minor
---

Render a result's `sources` and `alternatives` in `WebAdapter.renderCommandResult` after the reasoning section (supporting both `CommandResultInput` and AFD core's `Source` / `Alternative` wire shapes), escaping all values and linking only `http` and `https` source URLs. Added `RenderOptions.links` (default `true`) so callers rendering untrusted results under a no-link policy can keep URLs as escaped text (#5944).
