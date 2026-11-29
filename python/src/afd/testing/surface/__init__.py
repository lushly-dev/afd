"""
Surface validation for AFD command sets.

Cross-command analysis that detects duplicate descriptions, ambiguous naming,
overlapping schemas, and prompt injection risks.
"""

from afd.testing.surface.skill_limits import (
    CLAUDE_CODE_SKILL_LIMITS,
    CLAUDE_CODE_SOURCE,
    ClaudeCodeSkillLimits,
    SkillLimitFinding,
    SkillLimitRule,
    check_claude_code_skill_limits,
)
from afd.testing.surface.types import (
    ComplexityBreakdown,
    ComplexityResult,
    InjectionMatch,
    InjectionPattern,
    SurfaceCommand,
    SurfaceFinding,
    SurfaceRule,
    SurfaceValidationOptions,
    SurfaceValidationResult,
    SurfaceValidationSummary,
)
from afd.testing.surface.validate import validate_command_surface

__all__ = [
    "CLAUDE_CODE_SKILL_LIMITS",
    "CLAUDE_CODE_SOURCE",
    "ClaudeCodeSkillLimits",
    "ComplexityBreakdown",
    "ComplexityResult",
    "InjectionMatch",
    "InjectionPattern",
    "SkillLimitFinding",
    "SkillLimitRule",
    "SurfaceCommand",
    "SurfaceFinding",
    "SurfaceRule",
    "SurfaceValidationOptions",
    "SurfaceValidationResult",
    "SurfaceValidationSummary",
    "check_claude_code_skill_limits",
    "validate_command_surface",
]
