---
"afd-python": patch
---

### Fixed

- `exec_command` reports POSIX signal exits as `SIGNAL`, and `build_authenticated_endpoint` keeps empty query parameters (#6077).
- HTTP, SSE and Streamable HTTP tool listings now read all pages and reject repeated cursors or listings longer than 1,000 pages (#6077).
