"""Alfred commands — deterministic quality checks for the AFD repo."""

from alfred.commands.error_contracts import alfred_error_contracts
from alfred.commands.lint import alfred_lint
from alfred.commands.parity import alfred_parity
from alfred.commands.quality import alfred_quality
from alfred.commands.result_guards import alfred_result_guards

__all__ = [
    "alfred_error_contracts",
    "alfred_lint",
    "alfred_parity",
    "alfred_quality",
    "alfred_result_guards",
]
