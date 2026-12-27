---
"afd-python": patch
---

### Fixed

- **`afd.testing` scenario commands (`scenario_evaluate`, `scenario_list`, `scenario_coverage_cmd`)** no longer silently drop unparseable scenario files: `scenario_evaluate` reports them as `error` scenarios with `exit_code: 1` (and prints the error reason in terminal and markdown output), while `scenario_list` and `scenario_coverage_cmd` return them in `parse_errors` and `PARSE_ERROR` warnings without echoing raw file contents on YAML syntax errors (#6075).
- **`afd.testing.scenarios.parser`** catches invalid UTF-8 decoding errors and PyYAML constructor/nesting failures as `ParseError` results instead of crashing (#6075).
- **`scenario_evaluate`** stops after `partial` scenario outcomes under `fail_fast` (#6075).
- **`test_command_multiple`** requires cases with `expect_error` to actually fail with the expected error code (#6075).
- **`generate_test_report_hints`** handles steps with `error: None` without raising `AttributeError` and counts `partial` scenarios as failed; **`generate_coverage_hints`** prioritizes both `-create`/`-delete` and `.create`/`.delete` commands (#6075).
- **`McpTestingServer`** serializes `_agent_hints` as a JSON object, returns `None` (no stdio reply) for JSON-RPC notifications without an `id` member, and includes `"id": null` on `run_stdio_server` invalid-JSON parse errors (#6075).
