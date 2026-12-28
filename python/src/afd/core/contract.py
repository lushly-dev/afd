"""The version of the AFD contract this package implements, and helpers for
advertising and reading ``_meta["dev.afd/contract"]``
(``spec/tool-strategies.md#contract-advertisement``)."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any

CONTRACT_VERSION: str = "1.0"
"""The AFD contract version (``spec/VERSION`` in the repository) this package follows.

It is the version of the contract's core (result and errors, dispatch,
validation, batch and pipeline, exposure and the meta-tools) that every AFD
language shares; each profile has its own version in ``spec/registry.json``.
Its ``MAJOR.MINOR`` version is independent of ``afd.__version__``:
implementations that report the same contract version are meant to agree on
everything the core covers.

``afd-help`` reports it as ``contractVersion``. The TypeScript
(``AFD_CONTRACT_VERSION``), Rust (``afd::CONTRACT_VERSION``) and C++
(``afd::contract_version``) packages export the same value.
"""

CONTRACT_META_KEY: str = "dev.afd/contract"
"""The ``_meta`` key carrying the server's contract advertisement on ``server/discover`` and ``initialize``."""

PYTHON_SUPPORTED_PROFILES: Mapping[str, str] = MappingProxyType(
    {
        "app-calls": "1.0",
        "approvals": "1.0",
        "atomic-batch": "1.0",
        "authorization": "1.1",
        "confirmations": "1.0",
        "http": "1.0",
        "idempotency": "1.0",
        "journal": "1.0",
        "output-budgets": "1.0",
        "resource-subscriptions": "1.0",
        "resources-and-skills": "1.1",
        "server-card": "1.0",
        "streaming": "1.0",
        "tasks": "1.1",
    }
)
"""Constant table of profiles Python implements in full (every non-``na`` capability in
``spec/capabilities/python.json`` is ``yes``), mapped to each profile's version in
``spec/registry.json``. Checked by ``python/tests/test_contract_advertisement_vectors.py``."""


@dataclass(frozen=True)
class ServerContractProfile:
    """One advertised profile entry inside ``_meta["dev.afd/contract"].profiles``."""

    version: str


@dataclass(frozen=True)
class ServerContract:
    """Parsed AFD contract advertised by a server on ``server/discover`` or ``initialize``."""

    version: str
    profiles: Mapping[str, ServerContractProfile]

    def to_wire(self) -> dict[str, Any]:
        """Serialize as the wire JSON object with keys in ascending code-point order."""
        return {
            "version": self.version,
            "profiles": {
                profile_id: {"version": self.profiles[profile_id].version}
                for profile_id in sorted(self.profiles.keys())
            },
        }


def build_server_contract(
    profiles: Mapping[str, str],
    version: str = CONTRACT_VERSION,
) -> dict[str, Any]:
    """Build a wire-ready ``_meta["dev.afd/contract"]`` object with sorted profile keys."""
    sorted_profiles: dict[str, dict[str, str]] = {}
    for profile_id in sorted(profiles.keys()):
        profile_version = profiles[profile_id]
        if isinstance(profile_version, str) and len(profile_version) > 0:
            sorted_profiles[profile_id] = {"version": profile_version}
    return {"version": version, "profiles": sorted_profiles}


def parse_server_contract(meta: Any) -> ServerContract | None:
    """Leniently parse ``_meta["dev.afd/contract"]`` from a handshake ``_meta`` mapping.

    Implements ``spec/tool-strategies.md#contract-advertisement`` rules 3 and 4:
    returns ``None`` when the key is absent or the whole advertisement is malformed,
    never raises, drops malformed individual profile entries, ignores extra fields,
    and preserves unrecognized profile IDs.
    """
    if not isinstance(meta, Mapping):
        return None
    raw = meta.get(CONTRACT_META_KEY)
    if not isinstance(raw, Mapping):
        return None
    version = raw.get("version")
    if not isinstance(version, str) or len(version) == 0:
        return None
    raw_profiles = raw.get("profiles")
    if not isinstance(raw_profiles, Mapping):
        return None

    parsed_profiles: dict[str, ServerContractProfile] = {}
    string_keys = sorted(k for k in raw_profiles if isinstance(k, str))
    for profile_id in string_keys:
        entry = raw_profiles[profile_id]
        if not isinstance(entry, Mapping):
            continue
        entry_version = entry.get("version")
        if not isinstance(entry_version, str) or len(entry_version) == 0:
            continue
        parsed_profiles[profile_id] = ServerContractProfile(version=entry_version)

    return ServerContract(version=version, profiles=MappingProxyType(parsed_profiles))
