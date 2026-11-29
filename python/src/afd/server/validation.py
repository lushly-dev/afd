"""Enhanced validation utilities for AFD servers.

Mirrors the TypeScript validation.ts in @lushly-dev/afd-server,
providing field introspection, common patterns, and agent-friendly
error formatting on top of Pydantic validation.

Example:
    >>> from pydantic import BaseModel
    >>> from afd.server.validation import validate_input, is_valid
    >>>
    >>> class CreateInput(BaseModel):
    ...     title: str
    ...     count: int = 0
    >>>
    >>> result = validate_input(CreateInput, {"title": "hello"})
    >>> result.success
    True
    >>> is_valid(CreateInput, {"title": 123})
    False
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Annotated, Any, Generic, Literal, TypeVar

from pydantic import BaseModel, Field, field_validator
from pydantic import ValidationError as PydanticValidationError

from afd.core.errors import CommandError
from afd.core.result import CommandResult, failure
from afd.core.schema_validation import (
    DEFAULT_MAX_VALIDATION_ISSUES as DEFAULT_MAX_VALIDATION_ISSUES,
)
from afd.core.schema_validation import (
    SchemaValidationError,
    resolve_max_validation_issues,
    schema_error_details,
)

T = TypeVar("T")

# ═══════════════════════════════════════════════════════════════════════════════
# TYPES
# ═══════════════════════════════════════════════════════════════════════════════

UUID_REGEX = r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"

VALIDATION_ISSUE_CODES: tuple[str, ...] = (
    "invalid_type",
    "invalid_value",
    "too_small",
    "too_big",
    "unrecognized_keys",
    "invalid_format",
    "invalid_union",
    "not_multiple_of",
    "custom",
)
"""AFD's normative nine-code validation issue catalog (``spec/validation.md``)."""

_VALIDATION_ISSUE_CODE_SET = frozenset(VALIDATION_ISSUE_CODES)

_PYDANTIC_CODE_MAP: dict[str, str] = {
    # Unrecognized keys
    "extra_forbidden": "unrecognized_keys",
    # Multiple of
    "multiple_of": "not_multiple_of",
    # Unions
    "union_tag_invalid": "invalid_union",
    "union_tag_not_found": "invalid_union",
    # Value / enum / literal
    "enum": "invalid_value",
    "literal_error": "invalid_value",
    "finite_number": "invalid_value",
    # Too small
    "string_too_short": "too_small",
    "too_short": "too_small",
    "bytes_too_short": "too_small",
    "list_too_short": "too_small",
    "set_too_short": "too_small",
    "tuple_too_short": "too_small",
    "greater_than": "too_small",
    "greater_than_equal": "too_small",
    # Too big
    "string_too_long": "too_big",
    "too_long": "too_big",
    "bytes_too_long": "too_big",
    "list_too_long": "too_big",
    "set_too_long": "too_big",
    "tuple_too_long": "too_big",
    "less_than": "too_big",
    "less_than_equal": "too_big",
    "decimal_max_digits": "too_big",
    "decimal_max_places": "too_big",
    "decimal_whole_digits": "too_big",
    # Format / pattern
    "string_pattern_mismatch": "invalid_format",
    "uuid_parsing": "invalid_format",
    "uuid_version": "invalid_format",
    "date_parsing": "invalid_format",
    "date_from_datetime_parsing": "invalid_format",
    "date_from_datetime_inexact": "invalid_format",
    "time_parsing": "invalid_format",
    "datetime_parsing": "invalid_format",
    "datetime_from_date_parsing": "invalid_format",
    "datetime_object_invalid": "invalid_format",
    "timezone_naive": "invalid_format",
    "timezone_aware": "invalid_format",
    "timezone_offset": "invalid_format",
    "url_parsing": "invalid_format",
    "url_syntax_violation": "invalid_format",
    "url_too_long": "invalid_format",
    "url_scheme": "invalid_format",
    "json_invalid": "invalid_format",
    "ip_any_address": "invalid_format",
    "ip_v4_address": "invalid_format",
    "ip_v6_address": "invalid_format",
    "ip_v4_network": "invalid_format",
    "ip_v6_network": "invalid_format",
    "ip_v4_interface": "invalid_format",
    "ip_v6_interface": "invalid_format",
    # Type / missing
    "missing": "invalid_type",
    "none_required": "invalid_type",
    "int_from_float": "invalid_type",
    "int_parsing_size": "invalid_type",
    "string_unicode": "invalid_type",
    "is_instance_of": "invalid_type",
    "is_subclass_of": "invalid_type",
    "missing_argument": "invalid_type",
    "missing_positional_only_argument": "invalid_type",
    "missing_keyword_only_argument": "invalid_type",
    "unexpected_positional_argument": "invalid_type",
    "unexpected_keyword_argument": "invalid_type",
}


def map_pydantic_issue_code(pydantic_type: str) -> str:
    """Map a Pydantic v2 error ``type`` into AFD's closed nine-code validation catalog."""
    if pydantic_type in _VALIDATION_ISSUE_CODE_SET:
        return pydantic_type
    mapped = _PYDANTIC_CODE_MAP.get(pydantic_type)
    if mapped is not None:
        return mapped
    if pydantic_type.endswith(("_pattern_mismatch", "_format")):
        return "invalid_format"
    if pydantic_type.endswith(("_type", "_parsing")):
        return "invalid_type"
    return "custom"


@dataclass
class ValidationError:
    """A single validation error with path and metadata."""

    path: str
    message: str
    code: str
    expected: str | None = None
    received: str | None = None


@dataclass
class ValidationResult(Generic[T]):
    """Result of basic input validation."""

    success: bool
    data: T | None = None
    errors: list[ValidationError] = field(default_factory=list)
    truncated: bool = False
    limit: int | None = None
    total_errors: int | None = None


@dataclass
class EnhancedValidationResult(Generic[T]):
    """Result of enhanced validation with field introspection."""

    success: bool
    data: T | None = None
    errors: list[ValidationError] = field(default_factory=list)
    expected_fields: list[str] | None = None
    unexpected_fields: list[str] | None = None
    missing_fields: list[str] | None = None
    truncated: bool = False
    limit: int | None = None
    total_errors: int | None = None


class ValidationException(Exception):  # noqa: N818 — matches TypeScript API name
    """Exception raised by validate_or_throw with structured error details."""

    def __init__(self, errors: list[ValidationError]) -> None:
        self.errors = errors
        self.code = "VALIDATION_ERROR"
        super().__init__(format_validation_errors(errors))

    def to_command_error(self) -> CommandError:
        """Convert to a CommandError for use in failure responses."""
        from afd.core.schema_validation import validation_recovery

        error_dicts = [_error_to_dict(e) for e in self.errors]
        return CommandError(
            code=self.code,
            message="Input validation failed",
            suggestion=str(self),
            recovery=validation_recovery(errors=error_dicts),
            details={"errors": error_dicts},
        )


# ═══════════════════════════════════════════════════════════════════════════════
# VALIDATION FUNCTIONS
# ═══════════════════════════════════════════════════════════════════════════════


def validate_input(
    model_class: type[BaseModel],
    input_data: object,
    *,
    max_issues: int = DEFAULT_MAX_VALIDATION_ISSUES,
) -> ValidationResult[Any]:
    """Validate input data against a Pydantic model.

    Args:
        model_class: The Pydantic model class to validate against.
        input_data: The data to validate (dict or similar mapping).
        max_issues: Maximum number of issues to report (default: 100).

    Returns:
        A ValidationResult with success/data or errors.

    Example:
        >>> from pydantic import BaseModel
        >>> class MyInput(BaseModel):
        ...     name: str
        >>> result = validate_input(MyInput, {"name": "Alice"})
        >>> result.success
        True
    """
    limit = resolve_max_validation_issues(max_issues)
    try:
        data = model_class.model_validate(input_data)
        return ValidationResult(success=True, data=data, errors=[])
    except PydanticValidationError as exc:
        all_errors = _convert_pydantic_errors(exc)
        total = len(all_errors)
        truncated = total > limit
        return ValidationResult(
            success=False,
            data=None,
            errors=all_errors[:limit] if truncated else all_errors,
            truncated=truncated,
            limit=limit if truncated else None,
            total_errors=total if truncated else None,
        )


def validate_input_enhanced(
    model_class: type[BaseModel],
    input_data: object,
    *,
    max_issues: int = DEFAULT_MAX_VALIDATION_ISSUES,
) -> EnhancedValidationResult[Any]:
    """Validate input with field introspection (expected/unexpected/missing).

    Like validate_input but also reports which fields were expected,
    which were unexpected, and which required fields are missing.

    Args:
        model_class: The Pydantic model class to validate against.
        input_data: The data to validate.
        max_issues: Maximum number of issues to report (default: 100).

    Returns:
        An EnhancedValidationResult with field introspection details.

    Example:
        >>> from pydantic import BaseModel
        >>> class MyInput(BaseModel):
        ...     name: str
        ...     age: int = 0
        >>> result = validate_input_enhanced(MyInput, {"name": "Alice", "extra": 1})
        >>> result.unexpected_fields
        ['extra']
    """
    limit = resolve_max_validation_issues(max_issues)
    try:
        data = model_class.model_validate(input_data)
        return EnhancedValidationResult(success=True, data=data, errors=[])
    except PydanticValidationError as exc:
        all_errors = _convert_pydantic_errors(exc)
        total = len(all_errors)
        truncated = total > limit
        errors = all_errors[:limit] if truncated else all_errors
        schema_info = _extract_schema_info(model_class, input_data)
        return EnhancedValidationResult(
            success=False,
            data=None,
            errors=errors,
            expected_fields=schema_info["expected_fields"] or None,
            unexpected_fields=schema_info["unexpected_fields"] or None,
            missing_fields=schema_info["missing_fields"] or None,
            truncated=truncated,
            limit=limit if truncated else None,
            total_errors=total if truncated else None,
        )


def validate_or_throw(model_class: type[BaseModel], input_data: object) -> BaseModel:
    """Validate input and return the model, or raise ValidationException.

    Args:
        model_class: The Pydantic model class to validate against.
        input_data: The data to validate.

    Returns:
        The validated Pydantic model instance.

    Raises:
        ValidationException: If validation fails.

    Example:
        >>> from pydantic import BaseModel
        >>> class MyInput(BaseModel):
        ...     name: str
        >>> model = validate_or_throw(MyInput, {"name": "Alice"})
        >>> model.name
        'Alice'
    """
    result = validate_input(model_class, input_data)
    if not result.success:
        raise ValidationException(result.errors)
    return result.data  # type: ignore[return-value]


def is_valid(model_class: type[BaseModel], input_data: object) -> bool:
    """Check if input data is valid against a Pydantic model.

    Args:
        model_class: The Pydantic model class to validate against.
        input_data: The data to validate.

    Returns:
        True if valid, False otherwise.

    Example:
        >>> from pydantic import BaseModel
        >>> class MyInput(BaseModel):
        ...     name: str
        >>> is_valid(MyInput, {"name": "Alice"})
        True
        >>> is_valid(MyInput, {})
        False
    """
    try:
        model_class.model_validate(input_data)
        return True
    except PydanticValidationError:
        return False


# ═══════════════════════════════════════════════════════════════════════════════
# FORMATTING
# ═══════════════════════════════════════════════════════════════════════════════


def format_validation_errors(errors: list[ValidationError]) -> str:
    """Format validation errors as a human-readable string.

    Args:
        errors: List of validation errors.

    Returns:
        Formatted string describing the errors.

    Example:
        >>> err = ValidationError(path="name", message="required", code="missing")
        >>> format_validation_errors([err])
        'name: required'
    """
    if not errors:
        return "No validation errors"

    if len(errors) == 1:
        err = errors[0]
        if err.path == "(root)":
            return err.message
        return f"{err.path}: {err.message}"

    lines: list[str] = []
    for err in errors:
        if err.path == "(root)":
            lines.append(f"- {err.message}")
        else:
            lines.append(f"- {err.path}: {err.message}")
    return "\n".join(lines)


def format_enhanced_validation_error(
    errors: list[ValidationError],
    schema_info: dict[str, Any] | None = None,
) -> str:
    """Format validation errors with field introspection details.

    Produces agent-friendly output including unknown/missing/expected fields.

    Args:
        errors: List of validation errors.
        schema_info: Optional dict with expected_fields, unexpected_fields and
            missing_fields (the camelCase wire keys expectedFields,
            unexpectedFields and missingFields are accepted too), plus optional
            ``truncated`` and ``limit``.

    Returns:
        Formatted string with all available context.

    Example:
        >>> err = ValidationError(path="x", message="bad", code="err")
        >>> info = {"unexpected_fields": ["x"], "missing_fields": ["name"],
        ...         "expected_fields": ["name", "age"]}
        >>> format_enhanced_validation_error([err], info)
        'x: bad. Unknown field(s): x. Missing required field(s): name. Expected fields: name, age'
    """
    parts: list[str] = []
    if errors:
        parts.append(format_validation_errors(errors))
    if schema_info:
        unexpected = schema_info.get("unexpected_fields") or schema_info.get("unexpectedFields")
        if unexpected:
            parts.append(f"Unknown field(s): {', '.join(unexpected)}")
        missing = schema_info.get("missing_fields") or schema_info.get("missingFields")
        if missing:
            parts.append(f"Missing required field(s): {', '.join(missing)}")
        expected = schema_info.get("expected_fields") or schema_info.get("expectedFields")
        if expected:
            parts.append(f"Expected fields: {', '.join(expected)}")
        if schema_info.get("truncated"):
            shown = schema_info.get("limit") or len(errors)
            parts.append(f"Showing first {shown} validation issues; fix these and retry")
    return ". ".join(parts)


# ═══════════════════════════════════════════════════════════════════════════════
# PATTERNS (Annotated types & Pydantic models)
# ═══════════════════════════════════════════════════════════════════════════════

UuidStr = Annotated[str, Field(pattern=UUID_REGEX)]
"""String validated as a UUID v4 format."""

EmailStr = Annotated[str, Field(pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")]
"""String validated as a basic email format."""


class PaginationParams(BaseModel):
    """Pagination parameters with sensible defaults.

    Example:
        >>> params = PaginationParams()
        >>> params.limit
        20
        >>> params.offset
        0
    """

    limit: int = Field(default=20, ge=1, le=100)
    offset: int = Field(default=0, ge=0)


class SortParams(BaseModel):
    """Sorting parameters.

    Example:
        >>> params = SortParams(sort_by="created_at")
        >>> params.sort_order
        'asc'
    """

    sort_by: str
    sort_order: Literal["asc", "desc"] = "asc"


class SearchParams(BaseModel):
    """Search query parameters.

    Example:
        >>> params = SearchParams(query="hello world")
        >>> params.query
        'hello world'
    """

    query: str = Field(min_length=1, max_length=500)


class DateRangeParams(BaseModel):
    """Date range parameters with end > start validation.

    Dates should be ISO 8601 format strings.

    Example:
        >>> params = DateRangeParams(start="2025-01-01", end="2025-12-31")
    """

    start: str
    end: str

    @field_validator("end")
    @classmethod
    def end_must_be_after_start(cls, v: str, info: object) -> str:
        """Validate that end date is after start date."""
        # info.data contains already-validated fields
        data = getattr(info, "data", {})
        start = data.get("start")
        if start is not None:
            try:
                start_dt = datetime.fromisoformat(start)
                end_dt = datetime.fromisoformat(v)
                if end_dt <= start_dt:
                    raise ValueError("end must be after start")
            except (ValueError, TypeError) as e:
                if "end must be after start" in str(e):
                    raise
                # If dates can't be parsed, skip the comparison
                # (the format itself would be caught by other validators if needed)
        return v


# ═══════════════════════════════════════════════════════════════════════════════
# INTERNAL HELPERS
# ═══════════════════════════════════════════════════════════════════════════════


def _convert_pydantic_errors(exc: PydanticValidationError) -> list[ValidationError]:
    """Convert Pydantic ValidationError issues to our ValidationError list."""
    errors: list[ValidationError] = []
    for issue in exc.errors():
        loc = issue.get("loc", ())
        path = ".".join(str(p) for p in loc) if loc else "(root)"
        msg = issue.get("msg", "Validation error")
        raw_code = str(issue.get("type", "custom"))
        code = map_pydantic_issue_code(raw_code)

        error = ValidationError(path=path, message=msg, code=code)

        # Add expected/received for type errors (`spec/validation.md`: `expected` only on `invalid_type`).
        ctx = issue.get("ctx", {})
        if code == "invalid_type" and "expected" in ctx:
            error.expected = str(ctx["expected"])
        if code == "invalid_type" and "received" in ctx:
            error.received = str(ctx["received"])

        errors.append(error)
    return errors


def _extract_schema_info(model_class: type[BaseModel], input_data: object) -> dict[str, list[str]]:
    """Extract field introspection info from a model class and input data.

    Fields are reported under the name a caller sends: the field's alias when
    it has one, otherwise its name.
    """
    wire_names = {
        name: field_info.alias or name for name, field_info in model_class.model_fields.items()
    }
    expected_fields: list[str] = list(wire_names.values())
    unexpected_fields: list[str] = []
    missing_fields: list[str] = []

    if isinstance(input_data, dict):
        input_keys = set(input_data.keys())
        accepted = set(wire_names) | set(wire_names.values())

        # Unexpected: keys in input but not in model
        unexpected_fields = [str(key) for key in input_data if key not in accepted]

        # Missing: required fields not in input
        for name, field_info in model_class.model_fields.items():
            if field_info.is_required() and not {name, wire_names[name]} & input_keys:
                missing_fields.append(wire_names[name])

    return {
        "expected_fields": expected_fields,
        "unexpected_fields": unexpected_fields,
        "missing_fields": missing_fields,
    }


def _input_validation_failure(
    model_class: type[BaseModel] | dict[str, Any],
    input_data: object,
    exc: PydanticValidationError | SchemaValidationError,
    *,
    max_issues: int = DEFAULT_MAX_VALIDATION_ISSUES,
) -> CommandResult[Any]:
    """Build a VALIDATION_ERROR result from a pydantic error raised while parsing input.

    Reports field paths, messages and expected/unknown/missing fields under the
    TypeScript server's keys (``errors``, ``expectedFields``,
    ``unexpectedFields``, ``missingFields``), not the exception text or input
    values. Caps reported issues at ``max_issues`` and records ``truncated``,
    ``limit``, and ``totalErrors`` when exceeded.
    """
    resolved_limit = resolve_max_validation_issues(max_issues)
    truncated = False
    limit: int | None = None
    total_errors: int | None = None
    if isinstance(exc, SchemaValidationError):
        raw_details = schema_error_details(exc, max_issues=resolved_limit)
        errors = [ValidationError(**issue) for issue in raw_details["errors"]]
        schema_info: dict[str, Any] = {
            "expected_fields": raw_details.get("expectedFields", []),
            "unexpected_fields": raw_details.get("unexpectedFields", []),
            "missing_fields": raw_details.get("missingFields", []),
        }
        if raw_details.get("truncated"):
            truncated = True
            limit = raw_details.get("limit", resolved_limit)
            total_errors = raw_details.get("totalErrors")
    else:
        all_errors = _convert_pydantic_errors(exc)
        total = len(all_errors)
        if total > resolved_limit:
            truncated = True
            limit = resolved_limit
            total_errors = total
            errors = all_errors[:resolved_limit]
        else:
            errors = all_errors
        if isinstance(model_class, dict):
            raise TypeError("Pydantic validation error cannot occur for a JSON Schema dict")
        schema_info = dict(_extract_schema_info(model_class, input_data))
    details: dict[str, Any] = {"errors": [_error_to_dict(e) for e in errors]}
    for key, wire_key in (
        ("expected_fields", "expectedFields"),
        ("unexpected_fields", "unexpectedFields"),
        ("missing_fields", "missingFields"),
    ):
        if schema_info[key]:
            details[wire_key] = schema_info[key]
    if truncated:
        details["truncated"] = True
        details["limit"] = limit if limit is not None else len(errors)
        if total_errors is not None:
            details["totalErrors"] = total_errors
        schema_info["truncated"] = True
        schema_info["limit"] = details["limit"]
    from afd.core.schema_validation import validation_recovery

    return failure(
        CommandError(
            code="VALIDATION_ERROR",
            message="Input validation failed",
            suggestion=format_enhanced_validation_error(errors, schema_info),
            recovery=validation_recovery(
                errors=details["errors"],
                missing_fields=details.get("missingFields"),
                unexpected_fields=details.get("unexpectedFields"),
            ),
            details=details,
        )
    )


def _error_to_dict(error: ValidationError) -> dict[str, object]:
    """Convert a ValidationError dataclass to a plain dict."""
    result: dict[str, object] = {
        "path": error.path,
        "message": error.message,
        "code": error.code,
    }
    if error.expected is not None:
        result["expected"] = error.expected
    if error.received is not None:
        result["received"] = error.received
    return result
