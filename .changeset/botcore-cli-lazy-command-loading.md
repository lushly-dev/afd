---
"lushly-botcore": patch
---

### Changed

- **Load only the requested command and build one host per `botcore` CLI invocation** ([#6001](https://github.com/lushly-dev/afd/issues/6001)). `botcore` and `botcore.commands` now resolve public exports and submodules lazily via module `__getattr__` (preserving `botcore.registry` and `botcore.commands.skill_lint` precedence over same-named submodules), `botcore.cli` builds the Click command schema for only the subcommand being invoked without constructing a catalog host, `_cli_host` builds one `CommandHost` with only the invoked command and its host dependencies, and `botcore.host` defers importing `afd.server` (`run_off_tape`, `compose_middleware`, `host_confirmations`) and `botcore.docs` until needed.
