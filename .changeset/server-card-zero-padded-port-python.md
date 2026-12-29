---
"afd-python": patch
---

### Fixed

- **Zero-padded ports on Server Card routes and URLs** now work in Python (`afd.server.server_card`): `_parse_strict_port` drops leading zeros before checking the 5-digit limit and range (`0`–`65535`), so Python now accepts zero-padded ports such as `Host: localhost:000080`, `https://x.example:000443/mcp`, and long leading-zero prefixes without raising an integer-digit limit error. Ports over `65535`, empty ports, signed ports, and very long non-zero ports continue to fail with HTTP `400` on the card route or `InvalidServerCardError` at card construction (#6427).
