---
"afd-python": minor
---

### Added

- **`afd.testing.create_server_test_registry` and `ServerTestRegistry`** ([#4427](https://github.com/lushly-dev/afd/issues/4427)): a `CommandRegistry` for tests whose `execute`, `execute_batch` and `execute_stream` run the server engine (`create_server`), with input validation, middleware, approval admission, context fields and result metadata. Options go to `create_server`. Its `execute` is the trusted host's call, like `MCPServer.execute`: it checks exposure only when the context names an interface, and `afd-batch` and `afd-pipe`, whose results are not a `CommandResult`, are not found through `execute` (use `execute_batch`, or its `server`) except in an app's call, which the grant check refuses first. TypeScript's `createDirectTestRegistry` (#1747) is the agent boundary instead; to test what an in-process agent sees, use `afd.direct.create_direct_registry`.

### Changed

- **The `isolated_registry` and `mock_server` fixtures run the server engine's steps** ([#4427](https://github.com/lushly-dev/afd/issues/4427)), not the core executor alone. `isolated_registry` returns a `ServerTestRegistry`. `MockServer` keeps its API and its `Actor(kind="test")` default, with these differences:
  - A result from a handler carries `metadata`; a refusal before the handler (validation, approval) does not.
  - A command whose approval policy needs a person is refused with `APPROVAL_UNAVAILABLE` unless the approval middleware is given.
  - Unknown commands get the server's `COMMAND_NOT_FOUND` guidance.
  - A call is held to the server's default deadline.
  - Handler errors are logged by `afd.server`, not `afd.testing`.
  - A `define_command` function is registered as itself: the engine validates its input with its own schema and enforces its declarations (approval, scopes, exposure, version, task, output budget, ...). The mock's `description`, `expose` and `contexts` override them when given; its `input_schema` applies only to plain functions, and a decorated function without `expose` keeps its own exposure instead of the mock's MCP default.
  - `afd-call`, `afd-discover` and `afd-detail` run through `execute`, so the not-found guidance works there. An omitted input, single or batched, is still `{}`, and replacing a command with one not exposed to MCP removes its registered handler from the mock transport.
  - Registration runs the server's definition checks on the mock's `input_schema` and a decorated function's declarations: an unsupported schema keyword, an invalid declaration or a meta-tool name raises `ValueError` or `TypeError` there, and a name that is not `domain-action` warns. Registering a name again still replaces the command.

### Fixed

- **`afd-detail` refuses input that is not an object** with `VALIDATION_ERROR`, as `afd-discover` does, instead of raising `AttributeError` from `server.execute` ([#4427](https://github.com/lushly-dev/afd/issues/4427)).

### Deprecated

- **Executing through `create_command_registry()`** ([#4427](https://github.com/lushly-dev/afd/issues/4427)): its `execute`, `execute_batch` and `execute_stream` skip the server engine's validation callbacks, approval admission, context fields, hidden-command checks and result metadata. Use `afd.direct.create_direct_registry` or `create_server`, and `create_server_test_registry` in tests. The options only those methods read (all but `allow_task_input`) are deprecated with them. Registering and looking up commands is not deprecated, and behaviour is unchanged, matching TypeScript's `createCommandRegistry` (#1747).
