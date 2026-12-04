---
"@lushly-dev/specimen": minor
---

`serveSpecimens({ root, port, host })` serves the bench's index and preview pages from Vite's dev server, on `127.0.0.1` by default: an edited source is rebuilt on its next request, and a changed configuration or story file serves its new catalog from the next page load (#921).
