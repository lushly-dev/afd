---
"afd-python": minor
---

### Added

- **`afd.testing.surface.check_claude_code_skill_limits`** checks a `skills/list` manifest against Claude Code's limits (100 skills per server, 100 KB per text file, 400 KB per skill, and no archives, unsupported binaries or `dist/` text files) on the shared vectors (#2627).
- **`afd validate --surface`** reads `skills/list` when a server's capabilities declare `io.modelcontextprotocol/skills`, prints skill limit warnings (and includes them in `--json` output), honours `--suppress <rule>` / `<rule>:<skill>`, and fails only under `--strict` (#2627).
- **Python transports** (`StreamableHttpTransport`, `SseTransport`, `HttpTransport`, `MockTransport`) expose server `capabilities` and a generic `send_request(method, params)` method (#2627).

### Fixed

- **`afd --json validate --surface`** now exits with status 1 when validation fails (matching human output and `afd validate`), and lazy-loads pytest fixtures in `afd.testing` so `afd[cli]` installs run `afd validate --surface` without `pytest` installed (#2627).
