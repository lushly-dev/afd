---
"@lushly-dev/specimen": patch
---

The native Specimen host now joins finished request tasks as the request loop runs instead of retaining them until `close`, preventing memory growth during long-lived server and watch runs (#6772).
