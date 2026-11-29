"""Alfred plugin — BotCorePlugin implementation.

Registers Alfred's commands, docs, and identity with botcore's plugin system.
Discovered automatically via the ``botcore.plugins`` entry point.
"""

from botcore import PluginRegistry

from alfred.commands.error_contracts import alfred_error_contracts
from alfred.commands.lint import alfred_lint
from alfred.commands.parity import alfred_parity
from alfred.commands.quality import alfred_quality
from alfred.commands.result_guards import alfred_result_guards

DOCS = """\
# Alfred — AFD Repo Quality Bot

Alfred provides deterministic quality tooling as MCP commands.
Anything that can be checked mechanically, Alfred checks — so agents
can skip the expensive reasoning.

## Commands

| Command | Description |
|---------|-------------|
| `alfred_lint(path)` | Run AFD architecture compliance validation |
| `alfred_parity(path)` | Check cross-language API surface parity (TS, Python, Rust, C++) |
| `alfred_quality(path)` | Validate semantic quality of command descriptions |
| `alfred_result_guards(path)` | Detect silent early returns guarded on CommandResult in tests |
| `alfred_error_contracts(path)` | Verify command handlers only return declared error codes |

## Usage (via alfred-run)

```python
result = await alfred_lint()
result = await alfred_lint("packages/core")
result = await alfred_parity()
result = await alfred_quality("packages")
result = await alfred_result_guards("packages")
result = await alfred_error_contracts("packages")
```

## CLI

```
alfred --workspace . lint [--path DIR]
alfred --workspace . parity [--path DIR]
alfred --workspace . quality [--path DIR]
alfred --workspace . result-guards [--path DIR]
alfred --workspace . error-contracts [--path DIR]
```
"""


class AlfredPlugin:
    """BotCorePlugin for the AFD repo quality bot."""

    # Legacy auto-discovery remains trusted-local. Managed hosts use build_alfred_host,
    # whose wrappers require explicit target context and policies.
    host_context_safe = False

    def register(self, registry: PluginRegistry) -> None:
        registry.set_mcp_name("alfred")
        registry.set_cli_name("alfred")
        registry.add_commands(
            [
                alfred_lint,
                alfred_parity,
                alfred_quality,
                alfred_result_guards,
                alfred_error_contracts,
            ]
        )
        registry.add_docs("alfred", DOCS)

    def config_schema(self):
        return None
