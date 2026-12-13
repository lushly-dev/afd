"""Fail-closed dedicated provider instance binding for restricted cells and reviewers (#4012).

T3 Code supports per-instance environments on named provider instances (``providerInstanceId``).
To prevent Antigravity cells and Codex reviewers from inheriting the host's GitHub sign-in, every
restricted launch must bind:

- execution ``host``,
- ``role`` (``"cell"`` worker vs ``"reviewer"``; Codex/Astra is prohibited for ``"cell"``),
- ``provider`` family (``"antigravity"``, ``"codex"``, ``"claude"``),
- exact dedicated ``instance_id`` (never an ordinary or built-in instance), and
- current approved ``config_revision`` and host-derived read-only token digest.

Verification runs BEFORE the launcher is invoked, requires readable T3 Code ``providerInstances``
settings with a matching driver and host-derived environment evidence (installed revision, instance,
role, and token digest), and makes zero launch calls on rejection. ``verify_attached_instance``
runs a second check at ``cell-attach`` against the thread's actual instance and current host
configuration before activating the cell or issuing a writer token.
"""

from __future__ import annotations

import hmac
import json
import os
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypeVar

from botcore_factory import dials
from botcore_factory.cell_env import (
    CELL_CONFIG_REVISION_ENV,
    CELL_INSTANCE_ENV,
    CELL_ROLE_ENV,
    token_digest,
)
from botcore_factory.gateway.secrets import check_text
from botcore_factory.private_files import read_private_key_with_mtime
from botcore_factory.runtime import EXTERNAL, STOP, Refusal, fix_input

_T = TypeVar("_T")

#: Roles that may bind a restricted provider instance.
ROLES: frozenset[str] = frozenset({"cell", "reviewer"})
#: Allowed provider families per role. Codex/Astra is strictly prohibited for unattended cells.
ROLE_PROVIDERS: dict[str, frozenset[str]] = {
    "cell": frozenset({"claude", "antigravity"}),
    "reviewer": frozenset({"claude", "antigravity", "codex"}),
}
#: Built-in / ordinary T3 Code instance identifiers that can never serve as restricted bindings.
ORDINARY_INSTANCE_IDS: frozenset[str] = frozenset(
    {"claude", "claudeagent", "anthropic", "antigravity", "google", "codex", "openai"}
)
#: Environment variable overriding the host's restricted-instance bindings file.
BINDINGS_FILE_ENV = "FACTORY_CELL_INSTANCES_FILE"
#: Environment variable overriding T3 Code's ``settings.json`` path on the host.
T3_SETTINGS_FILE_ENV = "FACTORY_T3_SETTINGS_FILE"


def _provider_family(raw: str) -> str | None:
    lowered = raw.strip().lower()
    for family, members in dials.PROVIDER_FAMILIES.items():
        if lowered == family or lowered in {m.lower() for m in members}:
            return family
    base = raw.rsplit("_", 1)[0].strip().lower()
    for family, members in dials.PROVIDER_FAMILIES.items():
        if base == family or base in {m.lower() for m in members}:
            return family
    return None


def _is_sha256_hex(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    cleaned = value.strip().lower()
    return len(cleaned) == 64 and all(ch in "0123456789abcdef" for ch in cleaned)


def is_ordinary_instance(
    instance_id: str,
    ordinary_instances: Sequence[str] = (),
) -> bool:
    """Whether ``instance_id`` names an ordinary/built-in instance rather than a restricted one."""
    cleaned = instance_id.strip().lower()
    if not cleaned or cleaned in ORDINARY_INSTANCE_IDS:
        return True
    return cleaned in {name.strip().lower() for name in ordinary_instances if name.strip()}


@dataclass(frozen=True)
class RestrictedInstanceBinding:
    """One approved host-scoped binding to a dedicated restricted T3 Code provider instance."""

    host: str
    role: str
    provider: str
    instance_id: str
    config_revision: str
    enabled: bool = True
    plan_group: str | None = None
    ordinary_instances: tuple[str, ...] = ()
    token_digest: str | None = None


@dataclass(frozen=True)
class LaunchRequest:
    """Parameters for launching a restricted cell or reviewer on a specific execution host."""

    host: str
    role: str
    provider: str
    instance_id: str
    config_revision: str
    task_args: Mapping[str, Any] = field(default_factory=dict)
    current_token_digest: str | None = None


@dataclass(frozen=True)
class VerifiedBinding:
    """A binding verified against both the host registry and T3 Code's ``providerInstances``."""

    binding: RestrictedInstanceBinding
    verified_driver: str
    verified_token_digest: str | None = None


def default_bindings_path(env: Mapping[str, str] | None = None) -> Path:
    source: Mapping[str, str] = os.environ if env is None else env
    override = source.get(BINDINGS_FILE_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    home = source.get("HOME") or source.get("USERPROFILE")
    base = Path(home) if home else Path.home()
    return base / ".config" / "factory-gateway" / "cell-instances.json"


def default_t3_settings_path(env: Mapping[str, str] | None = None) -> Path:
    source: Mapping[str, str] = os.environ if env is None else env
    override = source.get(T3_SETTINGS_FILE_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    home = source.get("HOME") or source.get("USERPROFILE")
    base = Path(home) if home else Path.home()
    return base / ".t3" / "userdata" / "settings.json"


def load_t3_provider_instances(path: Path | None = None) -> dict[str, Any]:
    """Read T3 Code's ``providerInstances`` mapping from ``settings.json``; fails closed."""
    target = path or default_t3_settings_path()
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"Cannot read T3 Code settings at {target}: {exc}",
            "Confirm T3 Code settings.json is readable on the host before launching or attaching",
            recovery=EXTERNAL,
        ) from exc
    instances = data.get("providerInstances") if isinstance(data, dict) else None
    if not isinstance(instances, dict):
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code settings at {target} define no providerInstances object",
            "Provision dedicated restricted providerInstances in T3 Code settings.json",
            recovery=EXTERNAL,
        )
    return instances


class HostInstanceInspector:
    """Reads live host restricted-instance bindings, T3 Code settings, and thread metadata."""

    def __init__(
        self,
        *,
        bindings_path: Path | None = None,
        settings_path: Path | None = None,
        threads_dir: Path | None = None,
        thread_resolver: Callable[[str], str | None] | None = None,
    ) -> None:
        self._bindings_path = bindings_path
        self._settings_path = settings_path
        self._threads_dir = threads_dir
        self._thread_resolver = thread_resolver

    def bindings(self) -> tuple[RestrictedInstanceBinding, ...]:
        return load_bindings(self._bindings_path or default_bindings_path())

    def provider_instances(self) -> Mapping[str, Any]:
        return load_t3_provider_instances(self._settings_path or default_t3_settings_path())

    def thread_instance(self, thread: str) -> str | None:
        cleaned = thread.strip()
        if not cleaned:
            return None
        if self._thread_resolver is not None:
            resolved = self._thread_resolver(cleaned)
            return resolved.strip() if isinstance(resolved, str) and resolved.strip() else None
        if "/" in cleaned or "\\" in cleaned or ".." in cleaned:
            return None
        base_dir = self._threads_dir or (
            (self._settings_path or default_t3_settings_path()).parent / "threads"
        )
        candidate = base_dir / f"{cleaned}.json"
        try:
            payload = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(payload, dict):
            return None
        raw = (
            payload.get("providerInstanceId")
            or payload.get("providerInstance")
            or payload.get("provider_instance")
        )
        return raw.strip() if isinstance(raw, str) and raw.strip() else None


def load_bindings(path: Path) -> tuple[RestrictedInstanceBinding, ...]:
    """Load and strictly validate restricted-instance bindings from a private JSON file."""
    try:
        raw, _mtime = read_private_key_with_mtime(path, owner_label="the cell host user")
    except (OSError, ValueError) as exc:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"Cannot read restricted-instance bindings at {path}: {exc}",
            "Provision a mode 0600 regular cell-instances.json on the host before launching",
            recovery=EXTERNAL,
        ) from exc
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"Restricted-instance bindings at {path} are not valid JSON: {exc}",
            "Repair cell-instances.json with valid version 1 bindings",
            recovery=EXTERNAL,
        ) from exc
    if (
        not isinstance(data, dict)
        or data.get("version") != 1
        or not isinstance(data.get("bindings"), list)
    ):
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"Restricted-instance bindings at {path} must be a version 1 object "
            "with a bindings list",
            'Write {"version": 1, "bindings": [...]} to cell-instances.json',
            recovery=EXTERNAL,
        )
    parsed: list[RestrictedInstanceBinding] = []
    for idx, item in enumerate(data["bindings"]):
        if not isinstance(item, dict):
            raise Refusal(
                "INSTANCE_UNVERIFIABLE",
                f"Binding entry {idx} in {path} is not an object",
                "Fix the malformed binding entry in cell-instances.json",
                recovery=EXTERNAL,
            )
        host = item.get("host")
        role = item.get("role")
        provider = item.get("provider")
        instance_id = item.get("instanceId") or item.get("instance_id")
        revision = item.get("configRevision") or item.get("config_revision")
        enabled = item.get("enabled", True)
        if not (
            isinstance(host, str)
            and host.strip()
            and isinstance(role, str)
            and role.strip()
            and isinstance(provider, str)
            and provider.strip()
            and isinstance(instance_id, str)
            and instance_id.strip()
            and isinstance(revision, str)
            and revision.strip()
        ):
            raise Refusal(
                "INSTANCE_UNVERIFIABLE",
                f"Binding entry {idx} in {path} is missing required string fields",
                "Provide host, role, provider, instanceId and configRevision on every binding",
                recovery=EXTERNAL,
            )
        if not isinstance(enabled, bool):
            raise Refusal(
                "INSTANCE_UNVERIFIABLE",
                f"Binding entry {idx} in {path} has a non-boolean enabled flag",
                "Set enabled to true or false",
                recovery=EXTERNAL,
            )
        plan_group = item.get("planGroup") or item.get("plan_group")
        if plan_group is not None and (not isinstance(plan_group, str) or not plan_group.strip()):
            raise Refusal(
                "INSTANCE_UNVERIFIABLE",
                f"Binding entry {idx} in {path} has an invalid planGroup",
                "Provide a populated planGroup string or omit it",
                recovery=EXTERNAL,
            )
        raw_ord = item.get("ordinaryInstances") or item.get("ordinary_instances") or ()
        if not isinstance(raw_ord, (list, tuple)) or any(
            not isinstance(v, str) or not v.strip() for v in raw_ord
        ):
            raise Refusal(
                "INSTANCE_UNVERIFIABLE",
                f"Binding entry {idx} in {path} has invalid ordinaryInstances",
                "Provide a list of populated ordinary instance ids or omit it",
                recovery=EXTERNAL,
            )
        digest = item.get("tokenDigest") or item.get("token_digest")
        if digest is not None and not _is_sha256_hex(digest):
            raise Refusal(
                "INSTANCE_UNVERIFIABLE",
                f"Binding entry {idx} in {path} has an invalid SHA-256 tokenDigest",
                "Store a 64-character lowercase hex SHA-256 digest, never a raw token",
                recovery=EXTERNAL,
            )
        parsed.append(
            RestrictedInstanceBinding(
                host=host.strip(),
                role=role.strip().lower(),
                provider=provider.strip().lower(),
                instance_id=instance_id.strip(),
                config_revision=revision.strip(),
                enabled=enabled,
                plan_group=plan_group.strip() if isinstance(plan_group, str) else None,
                ordinary_instances=tuple(v.strip() for v in raw_ord),
                token_digest=digest.strip().lower() if isinstance(digest, str) else None,
            )
        )
    return tuple(parsed)


def plan_group_map(
    bindings: Sequence[RestrictedInstanceBinding],
) -> dict[str, tuple[str, tuple[str, ...]]]:
    """Map each instance id (restricted and ordinary) to ``(plan_group, partner_instance_ids)``
    so ``T3Plans`` and ``reconcile_shared_plans`` treat them as one shared allowance (#4012)."""
    groups: dict[str, set[str]] = {}
    for binding in bindings:
        if not binding.plan_group:
            continue
        members = groups.setdefault(binding.plan_group, set())
        members.add(binding.instance_id)
        members.update(binding.ordinary_instances)
    mapping: dict[str, tuple[str, tuple[str, ...]]] = {}
    for group, members in groups.items():
        ordered = tuple(sorted(members))
        for member in ordered:
            partners = tuple(other for other in ordered if other != member)
            mapping[member] = (group, partners)
    return mapping


def _collect_strings(value: Any, prefix: str, out: dict[str, str | None]) -> None:
    """Recursively collect mapping keys and values using index-only diagnostic paths."""
    if isinstance(value, str):
        out[prefix] = value
    elif isinstance(value, Mapping):
        for idx, (key, item) in enumerate(value.items()):
            _collect_strings(key, f"{prefix}.k[{idx}]", out)
            _collect_strings(item, f"{prefix}.v[{idx}]", out)
    elif isinstance(value, (list, tuple, set, frozenset)):
        for idx, item in enumerate(value):
            _collect_strings(item, f"{prefix}[{idx}]", out)


def assert_no_credentials_in_payload(
    payload: Any,
    *,
    forbidden_secrets: Sequence[str] = (),
) -> None:
    """Refuse task arguments or log payloads carrying raw credentials or secret patterns in
    keys or values, using index-only paths so caller text is never echoed in refusals."""
    fields: dict[str, str | None] = {}
    _collect_strings(payload, "args", fields)
    if not fields:
        return
    refusal = check_text(fields, [], 256 * 1024, allow_reserved_markers=True)
    if refusal is not None:
        raise Refusal(
            "CREDENTIAL_IN_ARGS",
            "Task arguments or logs contain a secret pattern; launch refused",
            "Pass credentials only through the restricted provider instance environment, never "
            "in task arguments or logs",
            recovery=STOP,
        )
    for secret in forbidden_secrets:
        if not secret:
            continue
        for field_name, text in fields.items():
            if text is not None and secret in text:
                raise Refusal(
                    "CREDENTIAL_IN_ARGS",
                    f"Task argument {field_name} contains a forbidden credential; launch refused",
                    "Remove credentials from task arguments and logs; bind them in the "
                    "restricted instance environment",
                    recovery=STOP,
                )


def _find_binding(
    host: str,
    role: str,
    provider: str,
    instance_id: str,
    bindings: Sequence[RestrictedInstanceBinding],
) -> RestrictedInstanceBinding:
    exact = [
        b
        for b in bindings
        if b.host == host
        and b.role == role
        and b.provider == provider
        and b.instance_id == instance_id
    ]
    if len(exact) > 1:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"Ambiguous bindings for ({host}, {role}, {provider}, {instance_id})",
            "Keep exactly one binding per (host, role, provider, instanceId)",
            recovery=EXTERNAL,
        )
    if exact:
        return exact[0]
    by_instance = [b for b in bindings if b.instance_id == instance_id]
    if by_instance:
        other = by_instance[0]
        if other.host != host:
            raise Refusal(
                "INSTANCE_HOST_MISMATCH",
                f"Instance {instance_id!r} is bound to host {other.host!r}, not {host!r}",
                "Use the restricted instance provisioned for this execution host",
                recovery=STOP,
            )
        if other.role != role:
            raise Refusal(
                "INSTANCE_ROLE_MISMATCH",
                f"Instance {instance_id!r} is bound to role {other.role!r}, not {role!r}",
                "Verify worker and reviewer instances separately; never reuse one role's "
                "binding for another",
                recovery=STOP,
            )
        if other.provider != provider:
            raise Refusal(
                "INSTANCE_PROVIDER_MISMATCH",
                f"Instance {instance_id!r} is bound to provider {other.provider!r}, not "
                f"{provider!r}",
                "Pass the exact provider matching the dedicated instance",
                recovery=STOP,
            )
    raise Refusal(
        "INSTANCE_BINDING_MISSING",
        f"No restricted binding exists for host={host!r}, role={role!r}, "
        f"provider={provider!r}, instance={instance_id!r}",
        "Provision and approve a dedicated restricted instance binding on this host; "
        "never fall back",
        recovery=EXTERNAL,
    )


def _installed_token_digest(entry: Mapping[str, Any], entry_env: Mapping[str, Any]) -> str | None:
    """Derive a SHA-256 read-only token digest from the host's configured instance environment."""
    gh_tok = entry_env.get("GH_TOKEN")
    github_tok = entry_env.get("GITHUB_TOKEN")
    has_gh = isinstance(gh_tok, str) and bool(gh_tok.strip())
    has_github = isinstance(github_tok, str) and bool(github_tok.strip())
    if has_github and not has_gh:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            "T3 Code instance environment sets GITHUB_TOKEN without GH_TOKEN",
            "Regenerate the restricted instance environment from build_instance_env so GH_TOKEN "
            "and GITHUB_TOKEN carry the same readonly token",
            recovery=EXTERNAL,
        )
    if has_gh:
        if has_github and not hmac.compare_digest(str(gh_tok).strip(), str(github_tok).strip()):
            raise Refusal(
                "INSTANCE_UNVERIFIABLE",
                "T3 Code instance environment has conflicting GH_TOKEN and GITHUB_TOKEN values",
                "Regenerate the restricted instance environment from build_instance_env",
                recovery=EXTERNAL,
            )
        return token_digest(str(gh_tok).strip())
    explicit = entry_env.get("FACTORY_CELL_TOKEN_DIGEST") or entry.get("tokenDigest")
    if _is_sha256_hex(explicit):
        return str(explicit).strip().lower()
    return None


def _verify_t3_provider_instance(
    instance_id: str,
    role: str,
    provider: str,
    provider_instances: Mapping[str, Any] | None,
    *,
    expected_revision: str,
    expected_token_digest: str | None,
) -> tuple[str, str | None]:
    """Verify the host T3 Code ``providerInstances`` entry has an active matching driver and
    host-derived environment evidence matching the approved revision and token digest."""
    if not isinstance(provider_instances, Mapping):
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code providerInstances settings are unavailable to verify {instance_id!r}",
            "Confirm T3 Code settings.json is readable on the host before launching",
            recovery=EXTERNAL,
        )
    entry = provider_instances.get(instance_id)
    if not isinstance(entry, Mapping):
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code providerInstances does not define dedicated instance {instance_id!r}",
            "Provision the dedicated instance in T3 Code before launching; never fall back",
            recovery=EXTERNAL,
        )
    if entry.get("enabled") is False:
        raise Refusal(
            "INSTANCE_DISABLED",
            f"T3 Code provider instance {instance_id!r} is disabled in settings",
            "Enable the dedicated restricted instance in T3 Code before launching",
            recovery=EXTERNAL,
        )
    raw_driver = entry.get("driver") or entry.get("provider") or entry.get("kind")
    if not isinstance(raw_driver, str) or not raw_driver.strip():
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code instance {instance_id!r} omits or has an unreadable driver field",
            "Configure an explicit driver matching the approved provider in T3 Code settings.json",
            recovery=EXTERNAL,
        )
    driver_family = _provider_family(raw_driver)
    if driver_family != provider:
        raise Refusal(
            "INSTANCE_PROVIDER_MISMATCH",
            f"T3 Code instance {instance_id!r} uses driver {raw_driver!r} "
            f"(family {driver_family!r}), not {provider!r}",
            "Fix the instance driver or binding so they name the same provider",
            recovery=STOP,
        )
    entry_env = entry.get("env")
    if not isinstance(entry_env, Mapping):
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code instance {instance_id!r} has no configured host env mapping",
            "Configure the instance env from build_instance_env before launching",
            recovery=EXTERNAL,
        )
    installed_rev = entry_env.get(CELL_CONFIG_REVISION_ENV)
    if not isinstance(installed_rev, str) or not installed_rev.strip():
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code instance {instance_id!r} env omits {CELL_CONFIG_REVISION_ENV}",
            "Set FACTORY_CELL_CONFIG_REVISION via build_instance_env before launching",
            recovery=EXTERNAL,
        )
    if installed_rev.strip() != expected_revision:
        raise Refusal(
            "INSTANCE_REVISION_STALE",
            f"Installed host revision {installed_rev.strip()!r} for {instance_id!r} does not "
            f"match approved revision {expected_revision!r}",
            "Refresh the T3 Code instance environment and approved revision together on rotation",
            recovery=EXTERNAL,
        )
    installed_instance = entry_env.get(CELL_INSTANCE_ENV)
    if not isinstance(installed_instance, str) or installed_instance.strip() != instance_id:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code instance {instance_id!r} env has mismatched {CELL_INSTANCE_ENV}",
            "Set FACTORY_CELL_INSTANCE via build_instance_env before launching",
            recovery=EXTERNAL,
        )
    installed_role = entry_env.get(CELL_ROLE_ENV)
    if not isinstance(installed_role, str) or installed_role.strip().lower() != role:
        raise Refusal(
            "INSTANCE_ROLE_MISMATCH",
            f"T3 Code instance {instance_id!r} env role does not match {role!r}",
            "Keep worker and reviewer instance environments separate",
            recovery=STOP,
        )
    host_digest = _installed_token_digest(entry, entry_env)
    if host_digest is None:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"T3 Code instance {instance_id!r} env has no verifiable read-only token digest",
            "Configure GH_TOKEN (via build_instance_env) or tokenDigest on the instance",
            recovery=EXTERNAL,
        )
    if expected_token_digest is not None and not hmac.compare_digest(
        expected_token_digest, host_digest
    ):
        raise Refusal(
            "INSTANCE_REVISION_STALE",
            f"Installed read-only token digest for {instance_id!r} does not match approved "
            f"revision {expected_revision!r}",
            "Update the T3 Code instance environment and approved revision together on rotation",
            recovery=EXTERNAL,
        )
    return raw_driver.strip(), host_digest


def verify_restricted_binding(
    request: LaunchRequest,
    bindings: Sequence[RestrictedInstanceBinding],
    *,
    provider_instances: Mapping[str, Any] | None = None,
    forbidden_secrets: Sequence[str] = (),
) -> VerifiedBinding:
    """Verify a restricted cell or reviewer launch request before any launch call runs.

    Always requires readable T3 Code ``providerInstances`` settings, a matching driver, and
    host-derived evidence of the installed revision, role, instance id, and read-only token
    digest. Never falls back.
    """
    role = request.role.strip().lower()
    provider = request.provider.strip().lower()
    host = request.host.strip()
    instance_id = request.instance_id.strip()
    revision = request.config_revision.strip()

    if role not in ROLES:
        raise Refusal(
            "INSTANCE_ROLE_MISMATCH",
            f"Unknown restricted launch role {request.role!r}",
            "Use role 'cell' or 'reviewer'",
            recovery=fix_input("role"),
        )
    if provider not in ROLE_PROVIDERS[role]:
        raise Refusal(
            "INSTANCE_ROLE_MISMATCH",
            f"Provider {provider!r} is prohibited for role {role!r} "
            "(unattended Codex/Astra cells are prohibited)",
            "Use an admitted provider for this role; keep Codex on reviewer paths only",
            recovery=STOP,
        )
    all_ordinary = tuple(name for b in bindings for name in b.ordinary_instances)
    if is_ordinary_instance(instance_id, all_ordinary):
        raise Refusal(
            "ORDINARY_INSTANCE_REFUSED",
            f"Instance {instance_id!r} is an ordinary/built-in instance and cannot run a "
            f"restricted {role}",
            "Bind a dedicated restricted provider instance configured from build_instance_env; "
            "never fall back to an ordinary instance",
            recovery=STOP,
        )
    if not host:
        raise Refusal(
            "INSTANCE_HOST_MISMATCH",
            "Execution host is missing",
            "Pass the verified execution host id",
            recovery=fix_input("host"),
        )
    if not revision:
        raise Refusal(
            "INSTANCE_REVISION_STALE",
            "Approved config_revision is missing",
            "Pass the current approved configuration revision for this restricted instance",
            recovery=fix_input("config_revision"),
        )
    assert_no_credentials_in_payload(request.task_args, forbidden_secrets=forbidden_secrets)

    binding = _find_binding(host, role, provider, instance_id, bindings)
    if not binding.enabled:
        raise Refusal(
            "INSTANCE_DISABLED",
            f"Restricted instance binding {instance_id!r} on {host!r} is disabled",
            "Enable the binding after host verification or choose an active approved binding",
            recovery=EXTERNAL,
        )
    if binding.config_revision != revision:
        raise Refusal(
            "INSTANCE_REVISION_STALE",
            f"Config revision {revision!r} does not match current approved revision "
            f"{binding.config_revision!r} for {instance_id!r}",
            "Refresh to the current approved configuration revision after rotation",
            recovery=EXTERNAL,
        )
    supplied_digest = (
        request.current_token_digest.strip().lower()
        if isinstance(request.current_token_digest, str) and request.current_token_digest.strip()
        else None
    )
    if request.current_token_digest is not None and not supplied_digest:
        raise Refusal(
            "INSTANCE_REVISION_STALE",
            f"Read-only token digest for {instance_id!r} is empty",
            "Update the instance environment and approved revision together on rotation",
            recovery=EXTERNAL,
        )
    if (
        binding.token_digest is not None
        and supplied_digest is not None
        and not hmac.compare_digest(binding.token_digest, supplied_digest)
    ):
        raise Refusal(
            "INSTANCE_REVISION_STALE",
            f"Read-only token digest for {instance_id!r} does not match the approved "
            f"revision {binding.config_revision!r}",
            "Update the instance environment and approved revision together on rotation",
            recovery=EXTERNAL,
        )

    expected_token_digest = binding.token_digest or supplied_digest
    verified_driver, host_digest = _verify_t3_provider_instance(
        instance_id,
        role,
        provider,
        provider_instances,
        expected_revision=binding.config_revision,
        expected_token_digest=expected_token_digest,
    )
    return VerifiedBinding(
        binding=binding,
        verified_driver=verified_driver,
        verified_token_digest=host_digest,
    )


def launch_restricted_child(
    request: LaunchRequest,
    bindings: Sequence[RestrictedInstanceBinding],
    launcher: Callable[[VerifiedBinding, LaunchRequest], _T],
    *,
    provider_instances: Mapping[str, Any] | None = None,
    forbidden_secrets: Sequence[str] = (),
) -> _T:
    """Verify ``request`` against approved restricted bindings, then invoke ``launcher``.

    Rejected requests raise :class:`Refusal` before ``launcher`` is ever called (zero launch calls).
    """
    verified = verify_restricted_binding(
        request,
        bindings,
        provider_instances=provider_instances,
        forbidden_secrets=forbidden_secrets,
    )
    return launcher(verified, request)


def verify_attached_instance(  # noqa: PLR0912, PLR0913 - explicit attach-time binding inputs (#4012)
    cell: Mapping[str, Any],
    *,
    thread: str = "",
    provider_instance: str | None,
    config_revision: str | None,
    current_token_digest: str | None = None,
    bindings: Sequence[RestrictedInstanceBinding] | None = None,
    provider_instances: Mapping[str, Any] | None = None,
    thread_instance: str | None = None,
    inspector: Any | None = None,
) -> tuple[str | None, str | None]:
    """Second check at ``cell-attach``: resolve the thread's actual provider instance and
    revalidate it against current host bindings and T3 Code settings before activating the cell
    or issuing a writer token (#4012)."""
    expected_instance = cell.get("providerInstance")
    expected_revision = cell.get("configRevision")
    if expected_instance is None and provider_instance is None:
        return None, None
    actual_instance = (provider_instance or "").strip()
    actual_revision = (config_revision or "").strip()
    if not actual_instance:
        raise Refusal(
            "INSTANCE_MISMATCH",
            f"Cell {cell.get('branch')} requires dedicated instance {expected_instance!r}, "
            "but cell-attach named no provider_instance",
            "Pass the actual provider_instance delegate_task used; drop and relaunch any cell "
            "started on an ordinary instance",
            recovery=STOP,
        )
    if inspector is not None:
        if bindings is None:
            bindings = inspector.bindings()
        if provider_instances is None:
            provider_instances = inspector.provider_instances()
        if thread_instance is None and thread:
            thread_instance = inspector.thread_instance(thread)
    if bindings is None or provider_instances is None:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"Cannot revalidate restricted cell {cell.get('branch')}: current host bindings or "
            "T3 Code providerInstances settings are unavailable",
            "Ensure cell-instances.json and T3 Code settings.json are readable on the host",
            recovery=EXTERNAL,
        )
    resolved_thread_instance = (thread_instance or "").strip()
    if not resolved_thread_instance:
        raise Refusal(
            "INSTANCE_UNVERIFIABLE",
            f"Cannot verify which provider instance thread {thread or '<unknown>'!r} actually "
            f"runs on for cell {cell.get('branch')}",
            "Confirm the thread's actual providerInstanceId before activating the cell",
            recovery=EXTERNAL,
        )
    all_ordinary = tuple(name for b in bindings for name in b.ordinary_instances)
    if is_ordinary_instance(actual_instance, all_ordinary) or is_ordinary_instance(
        resolved_thread_instance, all_ordinary
    ):
        raise Refusal(
            "ORDINARY_INSTANCE_REFUSED",
            f"Attached instance {resolved_thread_instance!r} is an ordinary/built-in instance",
            "Drop this cell and launch it on its dedicated restricted provider instance",
            recovery=STOP,
        )
    if resolved_thread_instance != actual_instance:
        raise Refusal(
            "INSTANCE_MISMATCH",
            f"Thread {thread!r} actually runs on instance {resolved_thread_instance!r}, not "
            f"{actual_instance!r}",
            "Drop this cell and launch it on the registered dedicated provider instance",
            recovery=STOP,
        )
    if (
        isinstance(expected_instance, str)
        and expected_instance
        and resolved_thread_instance != expected_instance
    ):
        raise Refusal(
            "INSTANCE_MISMATCH",
            f"Cell {cell.get('branch')} expected dedicated instance {expected_instance!r}, "
            f"got {resolved_thread_instance!r}",
            "Drop this cell and launch it on the registered dedicated provider instance",
            recovery=STOP,
        )
    if (
        isinstance(expected_revision, str)
        and expected_revision
        and actual_revision != expected_revision
    ):
        raise Refusal(
            "INSTANCE_REVISION_STALE",
            f"Cell {cell.get('branch')} expected config revision {expected_revision!r}, "
            f"got {actual_revision or 'none'!r}",
            "Relaunch the cell on the current approved configuration revision",
            recovery=STOP,
        )
    verify_restricted_binding(
        LaunchRequest(
            host=str(cell.get("machine") or ""),
            role="cell",
            provider=str(cell.get("planProvider") or ""),
            instance_id=resolved_thread_instance,
            config_revision=actual_revision or str(expected_revision or ""),
            current_token_digest=current_token_digest,
        ),
        bindings,
        provider_instances=provider_instances,
    )
    return resolved_thread_instance, actual_revision or None
