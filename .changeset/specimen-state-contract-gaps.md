---
'@lushly-dev/specimen': patch
---

`component-state@1` now sees a child's event that leaks out of the host, holds a sibling property one action changed to the shared event's detail, and requires the `input`/`change` pair to carry one detail. The state rules run only for a project with the `guides` key, a tag in `contract.state.error` that the manifest does not describe is refused, and the recorder is installed before a retained story's modules load.
