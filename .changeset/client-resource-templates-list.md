---
"@lushly-dev/afd-client": patch
---

`StreamableHttpTransport` passes `resources/templates/list` to the server, as it passes `resources/list` and `resources/read`, so a client can read the resource templates a server advertises.
