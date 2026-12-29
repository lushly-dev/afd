---
"afd-rust": patch
---

### Changed

- Rust MCP servers check scopes for the requested command first and skip confirmation setup when confirmations are off and the caller cannot answer a prompt (#6268).
