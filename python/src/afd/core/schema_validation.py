"""The command-input JSON Schema subset defined in spec/validation.md.

Validate the advertised JSON types before invoking a native Pydantic parser.
This keeps useful JSON conversions (UUID/date strings) without lax primitive
coercion. No third-party JSON Schema runtime is required by the base package.
"""

from __future__ import annotations

import copy
import json
import math
import re
from collections.abc import Callable, Mapping, Sequence
from datetime import date, datetime, time
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from afd.core.result import CommandResult

from afd.core.schema_registration import _reference, pattern_matches, starts_resource
from afd.core.schema_registration import check_schema as check_schema

MISSING = object()

DEFAULT_MAX_VALIDATION_ISSUES = 100
"""Normative default cap on reported issues per ``VALIDATION_ERROR`` (``spec/execution-controls.md``)."""


def resolve_max_validation_issues(max_issues: int | None) -> int:
    """Validate and normalize ``max_validation_issues`` (positive integer, default 100)."""
    if max_issues is None:
        return DEFAULT_MAX_VALIDATION_ISSUES
    if isinstance(max_issues, bool) or not isinstance(max_issues, int) or max_issues < 1:
        raise ValueError("max_validation_issues must be a positive integer")
    return max_issues


class SchemaValidationError(ValueError):
    """A rejected input, carrying the standard validation issue dictionaries."""

    def __init__(
        self,
        schema: dict[str, Any],
        value: Any,
        issues: list[dict[str, Any]],
        *,
        truncated: bool = False,
        limit: int | None = None,
        total_errors: int | None = None,
    ):
        super().__init__("Input validation failed")
        self.schema = schema
        self.value = value
        self.issues = issues
        self.truncated = truncated
        self.limit = limit
        self.total_errors = total_errors


def _kind(value: Any) -> str:
    if value is MISSING:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    return "object"


def _is_finite(value: int | float) -> bool:
    try:
        return math.isfinite(value)
    except OverflowError:
        # An int past the float range. The same number written `1e320` arrives as infinity.
        return False


def _matches_type(value: Any, kind: str) -> bool:
    actual = _kind(value)
    if kind == "integer":
        return actual == "number" and _is_finite(value) and int(value) == value
    return actual == kind and (kind != "number" or _is_finite(value))


def _equal(left: Any, right: Any) -> bool:
    if _kind(left) != _kind(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(_equal(left[key], right[key]) for key in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(
            _equal(a, b) for a, b in zip(left, right, strict=True)
        )
    return bool(left == right)


def _literal(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _format_valid(value: str, name: str) -> bool:
    try:
        if name == "uuid":
            return bool(
                re.fullmatch(
                    r"(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)",
                    value,
                )
            )
        if name == "email":
            return bool(
                re.fullmatch(
                    r"(?!\.)(?!.*\.\.)[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}",
                    value,
                )
            )
        if name == "date":
            return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", value, re.ASCII)) and bool(
                date.fromisoformat(value)
            )
        if name == "time":
            return bool(re.fullmatch(r"\d{2}:\d{2}:\d{2}(?:\.\d+)?", value, re.ASCII)) and bool(
                time.fromisoformat(value)
            )
        if not re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", value, re.ASCII
        ):
            return False
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


# A model plan returns only present fields, leaving defaults to Pydantic. MISSING
# asks the full walker to produce the canonical errors or handle a rare shape.
_ModelPlan = Callable[[Any], Any]
_ANNOTATIONS = {"title", "description", "default", "examples", "$defs", "definitions"}


def _model_plan(
    root: dict[str, Any], node: Any, plans: dict[int, _ModelPlan | None]
) -> _ModelPlan | None:
    """Compile only shapes whose successful projection is unambiguous."""
    if not isinstance(node, dict):
        return None
    if id(node) not in plans:
        # An edge back to a node still being compiled needs the recursive walker.
        plans[id(node)] = None
        plans[id(node)] = _compile_node(root, node, plans)
    return plans[id(node)]


def _compile_node(
    root: dict[str, Any], node: dict[str, Any], plans: dict[int, _ModelPlan | None]
) -> _ModelPlan | None:
    keys = node.keys() - _ANNOTATIONS
    if keys == {"$ref"} and isinstance(node["$ref"], str):
        try:
            target = _reference(root, node["$ref"])
        except ValueError:
            return None  # Registration owns schema diagnostics.
        return _model_plan(root, target, plans)
    options = node.get("anyOf")
    if (
        keys == {"anyOf"}
        and isinstance(options, list)
        and len(options) == 2
        and options[1] == {"type": "null"}
    ):
        branch = _model_plan(root, options[0], plans)
        if branch is None:
            return None
        return lambda value: None if value is None else branch(value)

    kind = node.get("type")
    if kind == "object" and keys <= {"type", "properties", "required"} and "properties" in node:
        fields = []
        required = node.get("required", [])
        properties = node["properties"]
        if (
            not isinstance(properties, dict)
            or not isinstance(required, list)
            or any(not isinstance(key, str) or key not in properties for key in required)
        ):
            return None
        for key, child in properties.items():
            plan = _model_plan(root, child, plans)
            if plan is None:
                return None
            fields.append((key, plan, key in required and "default" not in child))

        def project(value: Any) -> Any:
            if type(value) is not dict:
                return MISSING
            result = {}
            for name, check, mandatory in fields:
                if name in value:
                    parsed = check(value[name])
                    if parsed is MISSING:
                        return MISSING
                    result[name] = parsed
                elif mandatory:
                    return MISSING
            return result

        return project

    if kind == "array" and keys == {"type", "items"}:
        item = _model_plan(root, node["items"], plans)
        if item is None:
            return None

        def array(value: Any) -> Any:
            if type(value) is not list:
                return MISSING
            result = []
            for element in value:
                parsed = item(element)
                if parsed is MISSING:
                    return MISSING
                result.append(parsed)
            return result

        return array

    if kind == "string" and keys <= {"type", "minLength", "maxLength", "pattern"}:
        shortest = node.get("minLength")
        longest = node.get("maxLength")
        pattern = node.get("pattern")

        def string(value: Any) -> Any:
            if (
                type(value) is str
                and (shortest is None or len(value) >= shortest)
                and (longest is None or len(value) <= longest)
                and (not pattern or pattern_matches(pattern, value))
            ):
                return value
            return MISSING

        return string

    if kind in ("integer", "number") and keys <= {"type", "minimum", "maximum"}:
        lower = node.get("minimum")
        upper = node.get("maximum")

        def number(value: Any) -> Any:
            if (
                _matches_type(value, kind)
                and (lower is None or value >= lower)
                and (upper is None or value <= upper)
            ):
                return value
            return MISSING

        return number
    if kind == "boolean" and keys == {"type"}:
        return lambda value: value if type(value) is bool else MISSING
    return None


def validate_schema(
    schema: dict[str, Any],
    value: Any,
    *,
    max_issues: int = DEFAULT_MAX_VALIDATION_ISSUES,
) -> Any:
    """Validate, strip unknown properties, and insert unvalidated defaults."""
    limit = resolve_max_validation_issues(max_issues)
    issues: list[dict[str, Any]] = []

    def issue(
        errors: list[dict[str, Any]],
        path: str,
        code: str,
        message: str,
        expected: str | None = None,
    ) -> None:
        item: dict[str, Any] = {"path": path or "(root)", "code": code, "message": message}
        if expected is not None:
            item["expected"] = expected
        errors.append(item)

    def invalid_type(errors: list[dict[str, Any]], path: str, expected: str, current: Any) -> None:
        issue(
            errors,
            path,
            "invalid_type",
            f"Invalid input: expected {expected}, received {_kind(current)}",
            expected,
        )

    def siblings(
        node: dict[str, Any],
        keyword: str,
        current: Any,
        parsed: Any,
        path: str,
        errors: list[dict[str, Any]],
        refs: frozenset[tuple[int, int]],
    ) -> Any:
        rest = {key: child for key, child in node.items() if key != keyword}
        # `node` is already the innermost resource, so the copy is not one of its own.
        sibling_data = walk_node(rest, current, path, errors, refs)
        # A type-only sibling does not transform data. Object/array siblings
        # combine the values they declare with those of the selected branch.
        if (
            isinstance(parsed, dict)
            and isinstance(sibling_data, dict)
            and ("properties" in rest or "additionalProperties" in rest)
        ):
            return {**sibling_data, **parsed}
        return parsed

    # The schema resources around the node being walked, innermost last. A subschema with its
    # own `$id` starts a resource (Draft 2020-12), and a local `$ref` resolves against it.
    resources: list[dict[str, Any]] = [schema]

    def walk(
        node: dict[str, Any] | bool,
        current: Any,
        path: str,
        errors: list[dict[str, Any]],
        refs: frozenset[tuple[int, int]] = frozenset(),
    ) -> Any:
        # A boolean schema (spec/validation.md): `true` is `{}` and `false` is `not: {}`.
        if node is True:
            node = {}
        elif node is False:
            node = {"not": {}}
        if not starts_resource(node):
            return walk_node(node, current, path, errors, refs)
        resources.append(node)
        try:
            return walk_node(node, current, path, errors, refs)
        finally:
            resources.pop()

    def walk_node(
        node: dict[str, Any],
        current: Any,
        path: str,
        errors: list[dict[str, Any]],
        refs: frozenset[tuple[int, int]],
    ) -> Any:
        if "$ref" in node:
            target = _reference(resources[-1], node["$ref"])
            marker = (id(target), id(current))
            if marker in refs:
                raise ValueError("Non-progressing recursive schema reference")
            parsed = walk(target, current, path, errors, refs | {marker})
            return siblings(node, "$ref", current, parsed, path, errors, refs)
        if node.get("not") == {}:
            invalid_type(errors, path, "never", current)
            return current
        if "not" in node:
            trial: list[dict[str, Any]] = []
            walk(node["not"], current, path, trial, refs)
            if not trial:
                invalid_type(errors, path, "never", current)
                return current
        for keyword in ("anyOf", "oneOf"):
            if keyword not in node:
                continue
            branches = node[keyword]
            # Zod's discriminated-union semantics report the selected branch.
            if (
                keyword == "oneOf"
                and isinstance(current, dict)
                and all(isinstance(branch, dict) for branch in branches)
            ):
                discriminator = next(
                    (
                        key
                        for key, prop in branches[0].get("properties", {}).items()
                        if isinstance(prop, dict)
                        and "const" in prop
                        and all(
                            isinstance(branch.get("properties", {}).get(key), dict)
                            and "const" in branch["properties"][key]
                            for branch in branches
                        )
                    ),
                    None,
                )
                if discriminator is not None:
                    for branch in branches:
                        if _equal(
                            current.get(discriminator, MISSING),
                            branch["properties"][discriminator]["const"],
                        ):
                            return siblings(
                                node,
                                keyword,
                                current,
                                walk(branch, current, path, errors, refs),
                                path,
                                errors,
                                refs,
                            )
                    options = " | ".join(
                        repr(branch["properties"][discriminator]["const"]) for branch in branches
                    )
                    issue(
                        errors,
                        f"{path}.{discriminator}".lstrip("."),
                        "invalid_union",
                        f"Invalid discriminator value. Expected {options}",
                    )
                    return current
            matches = []
            for branch in branches:
                trial = []
                parsed = walk(branch, current, path, trial, refs)
                if not trial:
                    matches.append(parsed)
                    if keyword == "anyOf":
                        return siblings(node, keyword, current, parsed, path, errors, refs)
            if len(matches) == 1:
                return siblings(node, keyword, current, matches[0], path, errors, refs)
            message = "Invalid input: more than one option matched" if matches else "Invalid input"
            issue(errors, path, "invalid_union", message)
            return current
        if "allOf" in node:
            output = MISSING
            for branch in node["allOf"]:
                parsed = walk(branch, current, path, errors, refs)
                if isinstance(output, dict) and isinstance(parsed, dict):
                    output = {**output, **parsed}
                else:
                    output = parsed
            return siblings(node, "allOf", current, output, path, errors, refs)
        if "enum" in node or "const" in node:
            choices = node["enum"] if "enum" in node else [node["const"]]
            if not any(_equal(current, choice) for choice in choices):
                message = (
                    f"Invalid input: expected {_literal(choices[0])}"
                    if len(choices) == 1
                    else "Invalid option: expected one of "
                    + "|".join(_literal(choice) for choice in choices)
                )
                issue(errors, path, "invalid_value", message)
                return current
        declared = node.get("type")
        if declared is not None:
            types = declared if isinstance(declared, list) else [declared]
            if not any(_matches_type(current, kind) for kind in types):
                nonnull = [kind for kind in types if kind != "null"]
                if len(nonnull) > 1:
                    issue(errors, path, "invalid_union", "Invalid input")
                else:
                    expected = nonnull[0] if nonnull else "null"
                    if expected == "integer":
                        fractional = _kind(current) == "number" and _is_finite(current)
                        expected = "int" if fractional else "number"
                    invalid_type(errors, path, expected, current)
                return current
        if isinstance(current, dict):
            properties = node.get("properties", {})
            required = node.get("required", [])
            output = {}
            for key, child in properties.items():
                child_path = f"{path}.{key}".lstrip(".")
                if key in current:
                    output[key] = walk(child, current[key], child_path, errors)
                elif isinstance(child, dict) and "default" in child:
                    output[key] = copy.deepcopy(child["default"])
                elif key in required:
                    before = len(errors)
                    walk(child, MISSING, child_path, errors)
                    if len(errors) == before:
                        # An unconstrained schema accepts every JSON value,
                        # but missing is not a JSON value. Presence is still
                        # mandatory when the enclosing object requires it.
                        invalid_type(errors, child_path, "nonoptional", MISSING)
            for key in required:
                if key not in properties and key not in current:
                    invalid_type(errors, f"{path}.{key}".lstrip("."), "nonoptional", MISSING)
            extra = [key for key in current if key not in properties]
            additional = node.get("additionalProperties", None if "properties" in node else True)
            if additional is False and extra:
                label = "key" if len(extra) == 1 else "keys"
                issue(
                    errors,
                    path,
                    "unrecognized_keys",
                    f"Unrecognized {label}: " + ", ".join(_literal(key) for key in extra),
                )
            elif additional is True:
                output.update({key: current[key] for key in extra})
            elif isinstance(additional, dict):
                for key in extra:
                    output[key] = walk(
                        additional, current[key], f"{path}.{key}".lstrip("."), errors
                    )
            return output
        if isinstance(current, list):
            output = [
                walk(node.get("items", {}), item, f"{path}.{index}".lstrip("."), errors)
                for index, item in enumerate(current)
            ]
            for keyword, code, sign in (
                ("minItems", "too_small", ">="),
                ("maxItems", "too_big", "<="),
            ):
                bound = node.get(keyword)
                if bound is not None and (
                    (len(current) < bound) if code == "too_small" else (len(current) > bound)
                ):
                    issue(
                        errors,
                        path,
                        code,
                        f"Too {'small' if code == 'too_small' else 'big'}: expected array to have {sign}{bound} items",
                    )
            return output
        if isinstance(current, str):
            for keyword, code, sign in (
                ("minLength", "too_small", ">="),
                ("maxLength", "too_big", "<="),
            ):
                bound = node.get(keyword)
                if bound is not None and (
                    (len(current) < bound) if code == "too_small" else (len(current) > bound)
                ):
                    issue(
                        errors,
                        path,
                        code,
                        f"Too {'small' if code == 'too_small' else 'big'}: expected string to have {sign}{bound} characters",
                    )
            pattern = node.get("pattern")
            name = node.get("format")
            if name and (
                not _format_valid(current, name)
                or (pattern and not pattern_matches(pattern, current))
            ):
                message = {
                    "email": "Invalid email address",
                    "uuid": "Invalid UUID",
                    "date-time": "Invalid ISO datetime",
                    "date": "Invalid ISO date",
                    "time": "Invalid ISO time",
                }[name]
                issue(errors, path, "invalid_format", message)
            elif pattern and not pattern_matches(pattern, current):
                issue(
                    errors,
                    path,
                    "invalid_format",
                    f"Invalid string: must match pattern /{pattern}/",
                )
        if _kind(current) == "number":
            for keyword, code, sign in (
                ("minimum", "too_small", ">="),
                ("exclusiveMinimum", "too_small", ">"),
                ("maximum", "too_big", "<="),
                ("exclusiveMaximum", "too_big", "<"),
            ):
                bound = node.get(keyword)
                if (
                    bound is not None
                    and not {
                        ">=": current >= bound,
                        ">": current > bound,
                        "<=": current <= bound,
                        "<": current < bound,
                    }[sign]
                ):
                    issue(
                        errors,
                        path,
                        code,
                        f"Too {'small' if code == 'too_small' else 'big'}: expected {'int' if declared == 'integer' and abs(bound) == 9007199254740991 else 'number'} to be {sign}{bound}",
                    )
            if "multipleOf" in node:
                factor = node["multipleOf"]
                quotient = current / factor if _is_finite(current) else math.inf
                if not math.isfinite(quotient) or not math.isclose(
                    quotient, round(quotient), rel_tol=0, abs_tol=1e-10
                ):
                    issue(
                        errors,
                        path,
                        "not_multiple_of",
                        f"Invalid number: must be a multiple of {factor}",
                    )
        return current

    def release() -> None:
        nonlocal walk_node
        del walk_node

    try:
        parsed = walk(schema, value, "", issues)
    finally:
        # Break the mutual closure references even when a recursive ref raises.
        release()
    if issues:
        total = len(issues)
        truncated = total > limit
        kept = issues[:limit] if truncated else issues
        raise SchemaValidationError(
            schema,
            value,
            kept,
            truncated=truncated,
            limit=limit if truncated else None,
            total_errors=total if truncated else None,
        )
    return parsed


def schema_error_details(
    exc: SchemaValidationError,
    *,
    max_issues: int | None = None,
) -> dict[str, Any]:
    """Build portable issue and top-level field metadata for a rejected input."""
    issues = exc.issues
    truncated = exc.truncated
    limit = exc.limit
    total_errors = exc.total_errors
    if max_issues is not None:
        resolved = resolve_max_validation_issues(max_issues)
        if len(issues) > resolved:
            total_errors = total_errors if total_errors is not None else len(issues)
            issues = issues[:resolved]
            truncated = True
            limit = resolved
    properties = exc.schema.get("properties", {})
    details: dict[str, Any] = {"errors": issues}
    if properties:
        details["expectedFields"] = list(properties)
    if isinstance(exc.value, dict):
        unexpected = [str(key) for key in exc.value if key not in properties]
        missing = [
            key
            for key in exc.schema.get("required", [])
            if key not in exc.value
            and not (isinstance(properties.get(key), dict) and "default" in properties[key])
        ]
        if unexpected:
            details["unexpectedFields"] = unexpected
        if missing:
            details["missingFields"] = missing
    if truncated:
        details["truncated"] = True
        details["limit"] = limit if limit is not None else len(issues)
        if total_errors is not None:
            details["totalErrors"] = total_errors
    return details


def _top_level_field(path: str) -> str | None:
    if not path or path == "(root)":
        return None
    cut = len(path)
    dot = path.find(".")
    if 0 <= dot < cut:
        cut = dot
    bracket = path.find("[")
    if 0 <= bracket < cut:
        cut = bracket
    segment = path[:cut]
    return segment or None


def validation_recovery(
    *,
    errors: Sequence[Mapping[str, Any]] | None = None,
    missing_fields: Sequence[str] | None = None,
    unexpected_fields: Sequence[str] | None = None,
) -> Any:
    """Structured recovery for a schema input ``VALIDATION_ERROR`` (``spec/recovery.md``)."""
    from afd.core.errors import Recovery

    if unexpected_fields or any(item.get("code") == "unrecognized_keys" for item in (errors or ())):
        return Recovery(kind="external")
    seen: set[str] = set()
    needs: list[str] = []

    def _add(raw: Any) -> None:
        if not isinstance(raw, str):
            return
        field = _top_level_field(raw)
        if field and field not in seen:
            seen.add(field)
            needs.append(field)

    for missing in missing_fields or ():
        _add(missing)
    for item in errors or ():
        _add(item.get("path"))
    return Recovery(kind="fix-input", needs=needs) if needs else Recovery(kind="external")


def schema_validation_failure(
    exc: SchemaValidationError,
    *,
    max_issues: int | None = None,
) -> CommandResult[Any]:
    """A framework-independent VALIDATION_ERROR result for core execution."""
    from afd.core.errors import CommandError
    from afd.core.result import failure

    details = schema_error_details(exc, max_issues=max_issues)
    errors = details["errors"]
    rendered = [
        item["message"] if item["path"] == "(root)" else f"{item['path']}: {item['message']}"
        for item in errors
    ]
    parts = [rendered[0] if len(rendered) == 1 else "\n".join(f"- {item}" for item in rendered)]
    for key, label in (
        ("unexpectedFields", "Unknown field(s)"),
        ("missingFields", "Missing required field(s)"),
        ("expectedFields", "Expected fields"),
    ):
        if key in details:
            parts.append(f"{label}: {', '.join(details[key])}")
    if details.get("truncated"):
        shown = details.get("limit", len(errors))
        parts.append(f"Showing first {shown} validation issues; fix these and retry")
    return failure(
        CommandError(
            code="VALIDATION_ERROR",
            message="Input validation failed",
            suggestion=". ".join(parts),
            recovery=validation_recovery(
                errors=errors,
                missing_fields=details.get("missingFields"),
                unexpected_fields=details.get("unexpectedFields"),
            ),
            details=details,
        )
    )
