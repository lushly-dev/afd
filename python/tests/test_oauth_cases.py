"""Conformance tests loading every section of ``spec/vectors/authorization-client.json``
(``spec/authorization.md``, M9).

Mirrors ``packages/cli/src/oauth-cases.test.ts``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from afd.cli.credentials import redact_header_value, redact_url
from afd.cli.oauth_protocol import (
    authorization_server_metadata_urls,
    canonical_resource_uri,
    is_client_id_metadata_document_url,
    parse_www_authenticate,
    pkce_challenge_s256,
    protected_resource_metadata_urls,
    same_origin,
)

CASES_PATH = Path(__file__).resolve().parents[2] / "spec" / "vectors" / "authorization-client.json"
CASES: dict[str, Any] = json.loads(CASES_PATH.read_text(encoding="utf-8"))

EXPECTED_SECTIONS = [
    "authorizationServerMetadataUrls",
    "clientIdMetadataDocuments",
    "pkceS256",
    "protectedResourceMetadataUrls",
    "redaction",
    "resourceValidation",
    "wwwAuthenticate",
]


def test_loads_every_section_in_vector_file() -> None:
    array_keys = sorted(key for key, value in CASES.items() if isinstance(value, list))
    assert array_keys == EXPECTED_SECTIONS


@pytest.mark.parametrize(
    "case",
    CASES["wwwAuthenticate"],
    ids=[case["description"] for case in CASES["wwwAuthenticate"]],
)
def test_www_authenticate_cases(case: dict[str, Any]) -> None:
    parsed = parse_www_authenticate(case["header"])
    actual = None if parsed is None else parsed.to_wire()
    assert actual == case["expected"]


@pytest.mark.parametrize(
    "case",
    CASES["protectedResourceMetadataUrls"],
    ids=[case["description"] for case in CASES["protectedResourceMetadataUrls"]],
)
def test_protected_resource_metadata_url_cases(case: dict[str, Any]) -> None:
    assert protected_resource_metadata_urls(case["resource"]) == case["urls"]


@pytest.mark.parametrize(
    "case",
    CASES["authorizationServerMetadataUrls"],
    ids=[case["description"] for case in CASES["authorizationServerMetadataUrls"]],
)
def test_authorization_server_metadata_url_cases(case: dict[str, Any]) -> None:
    assert authorization_server_metadata_urls(case["issuer"]) == case["urls"]


@pytest.mark.parametrize(
    "case",
    CASES["pkceS256"],
    ids=[case["description"] for case in CASES["pkceS256"]],
)
def test_pkce_s256_cases(case: dict[str, Any]) -> None:
    assert pkce_challenge_s256(case["verifier"]) == case["challenge"]


@pytest.mark.parametrize(
    "case",
    CASES["clientIdMetadataDocuments"],
    ids=[case["description"] for case in CASES["clientIdMetadataDocuments"]],
)
def test_client_id_metadata_document_cases(case: dict[str, Any]) -> None:
    assert is_client_id_metadata_document_url(case["clientId"]) is case["valid"]


@pytest.mark.parametrize(
    "case",
    CASES["resourceValidation"],
    ids=[case["description"] for case in CASES["resourceValidation"]],
)
def test_resource_validation_cases(case: dict[str, Any]) -> None:
    if "expectedCanonical" in case:
        assert canonical_resource_uri(case["serverUrl"]) == case["expectedCanonical"]
    if "resourceMetadata" in case and "sameOrigin" in case:
        assert same_origin(case["serverUrl"], case["resourceMetadata"]) is case["sameOrigin"]


@pytest.mark.parametrize(
    "case",
    CASES["redaction"],
    ids=[case["description"] for case in CASES["redaction"]],
)
def test_redaction_cases(case: dict[str, Any]) -> None:
    if case["kind"] == "url":
        assert redact_url(case["input"]) == case["expected"]
    else:
        assert redact_header_value(case["name"], case["value"]) == case["expected"]
