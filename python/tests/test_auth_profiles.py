"""Claim profiles and the scope qualifier (``spec/authorization.md``, M3.2, M3.3, M5 to M7):
construction refusals, JWT verification under a profile, the qualifier's agreement checks, and
every published scope qualified over HTTP.

The shared cases in ``spec/vectors/authorization.json`` run in ``test_authorization_cases.py``; these
cover what they cannot: the verifier, the server options and the wire.
"""

from __future__ import annotations

import dataclasses
import json
from contextlib import asynccontextmanager
from typing import Any

import pytest

pytest.importorskip("cryptography")
httpx = pytest.importorskip("httpx")
pytest.importorskip("mcp")

from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import padding  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402

from afd import ExposeOptions, success  # noqa: E402
from afd.core.clock import fixed_clock  # noqa: E402
from afd.core.commands import CommandContext  # noqa: E402
from afd.core.errors import CommandError, ErrorCodes  # noqa: E402
from afd.server import (  # noqa: E402
    DEFAULT_CLAIM_PROFILE,
    ClaimProfile,
    Credentials,
    JwtIssuer,
    JwtVerifier,
    McpAuthOptions,
    ProtectedResource,
    ScopeChallenge,
    TokenRefused,
    TokenRules,
    TokenVerified,
    check_claims,
    check_jws_header,
    create_introspection_verifier,
    create_protected_resource,
    create_server,
    create_token_rules,
    jwks_key_source,
)
from afd.server.auth_dispatch import forbidden_response  # noqa: E402
from afd.server.auth_view import insufficient_scope_scopes  # noqa: E402
from tests.test_auth_verifier import (  # noqa: E402
    ISSUER,
    JWKS,
    KEYS,
    NOW,
    RESOURCE,
    _b64u,
    _b64u_json,
)
from tests.test_mcp_auth import MODERN_HEADERS, MODERN_META  # noqa: E402

QUALIFIER = "api://todo/"
AUDIENCE = "66666666-7777-8888-9999-aaaaaaaaaaaa"
METADATA_URL = "https://mcp.test.example/.well-known/oauth-protected-resource/mcp"
QUALIFIER_REFUSAL = r"scope_qualifier .* must be 1 to 255 OAuth scope token characters"
BAD_QUALIFIERS: tuple[Any, ...] = ("", "has space/", 42, "q" * 256)
ENTRA = ClaimProfile(
    token_types=("JWT",),
    audience=AUDIENCE,
    token_id_claim="uti",
    client_id_claim="azp",
    scope_claims=("scp", "roles"),
)
TASK_META = {
    **MODERN_META,
    "io.modelcontextprotocol/clientCapabilities": {
        "extensions": {"io.modelcontextprotocol/tasks": {}}
    },
}


def _sign(claims: dict[str, Any], typ: str = "at+jwt") -> str:
    """An RS256 JWS of exactly ``claims``, typed ``typ``, under the test issuer's key."""
    pair = KEYS["RS256"]
    header = {"alg": "RS256", "typ": typ, "kid": pair.kid}
    signing_input = f"{_b64u_json(header)}.{_b64u_json(claims)}".encode("ascii")
    signature = pair.private_key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
    return f"{signing_input.decode('ascii')}.{_b64u(signature)}"


def _entra_claims(**changes: Any) -> dict[str, Any]:
    """An Entra-shaped access token's claims: a GUID audience, ``uti`` and ``azp`` in place of
    ``jti`` and ``client_id``, scopes in ``scp`` (qualified and bare) and ``roles``. A change
    to ``None`` drops that claim."""
    claims: dict[str, Any] = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": "user-1",
        "azp": "agent-app",
        "uti": "uti-1",
        "iat": NOW - 10,
        "exp": NOW + 600,
        "scp": f"{QUALIFIER}todo:read todo:write",
        "roles": ["todo:admin", "todo:read"],
    }
    claims.update(changes)
    return {name: value for name, value in claims.items() if value is not None}


def _rfc9068_claims(**changes: Any) -> dict[str, Any]:
    claims: dict[str, Any] = {
        "iss": ISSUER,
        "aud": RESOURCE,
        "sub": "user-1",
        "client_id": "agent-1",
        "jti": "tok-1",
        "iat": NOW - 10,
        "exp": NOW + 600,
        "scope": "todo:read",
    }
    claims.update(changes)
    return {name: value for name, value in claims.items() if value is not None}


def _verifier(profile: ClaimProfile | None, *, qualifier: str | None = None) -> JwtVerifier:
    return JwtVerifier(
        create_token_rules(RESOURCE, scope_qualifier=qualifier),
        [
            JwtIssuer(
                issuer=ISSUER,
                alias="test-as",
                algorithms=("RS256",),
                keys=jwks_key_source(JWKS),
                profile=profile,
            )
        ],
        clock=fixed_clock(NOW * 1000),
    )


# ── The profile when built ─────────────────────────────────────────────────────


def test_a_profile_left_out_is_rfc_9068s() -> None:
    assert ClaimProfile() == DEFAULT_CLAIM_PROFILE
    assert DEFAULT_CLAIM_PROFILE.token_types == ("at+jwt",)
    assert DEFAULT_CLAIM_PROFILE.audience is None
    assert DEFAULT_CLAIM_PROFILE.token_id_claim == "jti"
    assert DEFAULT_CLAIM_PROFILE.client_id_claim == "client_id"
    assert DEFAULT_CLAIM_PROFILE.scope_claims == ("scope",)


def test_a_profile_keeps_its_sets_in_order_as_tuples_and_is_frozen() -> None:
    profile = ClaimProfile(token_types=["JWT", "at+jwt"], scope_claims=["roles", "scp"])
    assert profile.token_types == ("JWT", "at+jwt")
    assert profile.scope_claims == ("roles", "scp")
    with pytest.raises(AttributeError):
        profile.audience = "other"  # type: ignore[misc]


@pytest.mark.parametrize(
    ("options", "message"),
    [
        ({"token_types": ()}, r"token_types must be a non-empty sequence"),
        ({"token_types": "JWT"}, r"token_types must be a non-empty sequence"),
        ({"token_types": ("jwt",)}, r'token_types lists "jwt"; expected one of "at\+jwt", "JWT"'),
        ({"token_types": ("JWT", "JWT")}, r'token_types lists "JWT" more than once'),
        ({"scope_claims": []}, r"scope_claims must be a non-empty sequence"),
        ({"scope_claims": ("groups",)}, r'scope_claims lists "groups"; expected one of'),
        ({"scope_claims": ("scp", "roles", "scp")}, r'scope_claims lists "scp" more than once'),
        ({"token_id_claim": "oid"}, r'token_id_claim is "oid"; expected one of "jti", "uti"'),
        ({"client_id_claim": "cid"}, r'client_id_claim is "cid"; expected one of'),
        ({"client_id_claim": None}, r"client_id_claim is None; expected one of"),
        ({"audience": ""}, r'audience "" must be 1 to 255 visible ASCII characters'),
        ({"audience": "a b"}, r'audience "a b" must be 1 to 255'),
        ({"audience": "é"}, r"audience .* must be 1 to 255"),
        ({"audience": "a" * 256}, r"audience .* must be 1 to 255"),
        ({"audience": 7}, r"audience 7 must be 1 to 255"),
    ],
)
def test_a_profile_refuses_a_bad_setting_naming_it(options: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=rf"\[AFD\] claim profile {message}"):
        ClaimProfile(**options)


def test_an_audience_of_255_visible_characters_is_kept() -> None:
    assert ClaimProfile(audience="~" * 255).audience == "~" * 255


def test_the_rule_functions_refuse_a_profile_that_is_not_a_claim_profile() -> None:
    rules = create_token_rules(RESOURCE)
    with pytest.raises(ValueError, match=r"profile must be a ClaimProfile"):
        check_jws_header({"typ": "JWT"}, ("RS256",), {"token_types": ["JWT"]})  # type: ignore[arg-type]
    with pytest.raises(ValueError, match=r"profile must be a ClaimProfile"):
        check_claims(_rfc9068_claims(), ISSUER, rules, NOW, None, {"audience": AUDIENCE})  # type: ignore[arg-type]
    with pytest.raises(ValueError, match=r'issuer "test-as" profile must be a ClaimProfile'):
        JwtVerifier(
            create_token_rules(RESOURCE),
            [
                JwtIssuer(
                    issuer=ISSUER,
                    alias="test-as",
                    algorithms=("RS256",),
                    keys=jwks_key_source(JWKS),
                    profile={"token_types": ["JWT"]},  # type: ignore[arg-type]
                )
            ],
        )


# ── Verification under a profile ───────────────────────────────────────────────


@pytest.mark.asyncio
async def test_an_entra_shaped_token_verifies_under_its_profile_with_the_qualifier_stripped() -> (
    None
):
    result = await _verifier(ENTRA, qualifier=QUALIFIER).verify(_sign(_entra_claims(), "JWT"))
    assert isinstance(result, TokenVerified), result
    credentials = result.credentials
    assert credentials.client_id == "agent-app"
    assert credentials.subject == "user-1"
    assert credentials.resource == RESOURCE
    assert credentials.scopes == ("todo:read", "todo:write", "todo:admin")


@pytest.mark.asyncio
async def test_the_same_token_is_refused_by_an_issuer_without_a_profile() -> None:
    result = await _verifier(None).verify(_sign(_entra_claims(), "JWT"))
    assert result == TokenRefused(rule="typ", issuer="test-as")


@pytest.mark.asyncio
async def test_a_default_issuer_still_verifies_an_rfc_9068_token() -> None:
    result = await _verifier(None).verify(_sign(_rfc9068_claims()))
    assert isinstance(result, TokenVerified), result
    assert result.credentials.scopes == ("todo:read",)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("changes", "typ", "rule"),
    [
        ({}, "at+jwt", "typ"),
        ({"aud": RESOURCE}, "JWT", "audience"),
        ({"aud": [AUDIENCE, RESOURCE]}, "JWT", "audience"),
        ({"uti": None, "jti": "tok-1"}, "JWT", "claims"),
        ({"azp": None, "client_id": "agent-1"}, "JWT", "claims"),
        ({"scp": None, "roles": None, "scope": "todo:read"}, "JWT", "claims"),
        ({"nonce": "n-1"}, "JWT", "claims"),
        ({"at_hash": "h"}, "JWT", "claims"),
        ({"c_hash": "h"}, "JWT", "claims"),
        ({"roles": "todo:admin"}, "JWT", "scope-malformed"),
        ({"roles": ["todo:admin", "bad scope"]}, "JWT", "scope-malformed"),
    ],
)
async def test_a_profile_refuses_what_its_rules_do_not_admit(
    changes: dict[str, Any], typ: str, rule: str
) -> None:
    result = await _verifier(ENTRA, qualifier=QUALIFIER).verify(
        _sign(_entra_claims(**changes), typ)
    )
    assert result == TokenRefused(rule=rule, issuer="test-as")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_an_audience_array_of_exactly_one_matching_string_is_accepted() -> None:
    token = _sign(_entra_claims(aud=[AUDIENCE]), "JWT")
    assert isinstance(await _verifier(ENTRA).verify(token), TokenVerified)


@pytest.mark.asyncio
async def test_without_a_qualifier_qualified_scopes_stay_as_sent() -> None:
    result = await _verifier(ENTRA).verify(_sign(_entra_claims(), "JWT"))
    assert isinstance(result, TokenVerified), result
    assert result.credentials.scopes == (
        f"{QUALIFIER}todo:read",
        "todo:write",
        "todo:admin",
        "todo:read",
    )


# ── The qualifier's checks ─────────────────────────────────────────────────────


@pytest.mark.parametrize("qualifier", BAD_QUALIFIERS, ids=repr)
def test_every_place_a_qualifier_is_given_refuses_a_bad_one(qualifier: Any) -> None:
    with pytest.raises(ValueError, match=QUALIFIER_REFUSAL):
        create_token_rules(RESOURCE, scope_qualifier=qualifier)
    with pytest.raises(ValueError, match=QUALIFIER_REFUSAL):
        create_protected_resource(RESOURCE, [ISSUER], scope_qualifier=qualifier)
    with pytest.raises(ValueError, match=QUALIFIER_REFUSAL):
        create_server("bad-qualifier", auth=_auth(None, qualifier))


@pytest.mark.parametrize("qualifier", BAD_QUALIFIERS, ids=repr)
def test_the_rules_and_resource_refuse_a_bad_qualifier_however_they_are_built(
    qualifier: Any,
) -> None:
    rules = create_token_rules(RESOURCE)
    resource = create_protected_resource(RESOURCE, [ISSUER])
    with pytest.raises(ValueError, match=QUALIFIER_REFUSAL):
        TokenRules(resource=RESOURCE, scope_qualifier=qualifier)
    with pytest.raises(ValueError, match=QUALIFIER_REFUSAL):
        dataclasses.replace(rules, scope_qualifier=qualifier)
    with pytest.raises(ValueError, match=QUALIFIER_REFUSAL):
        dataclasses.replace(resource, scope_qualifier=qualifier)
    with pytest.raises(ValueError, match=QUALIFIER_REFUSAL):
        ProtectedResource(
            resource=RESOURCE,
            authorization_servers=(ISSUER,),
            metadata_urls=(METADATA_URL,),
            metadata_paths=("/.well-known/oauth-protected-resource/mcp",),
            scopes_supported=(),
            resource_name=None,
            require_bound_tokens=False,
            scope_qualifier=qualifier,
        )


@pytest.mark.asyncio
async def test_introspection_strips_the_qualifier_too() -> None:
    verifier = create_introspection_verifier(
        "https://introspect.test.example",
        create_token_rules(RESOURCE, scope_qualifier=QUALIFIER),
        lambda _token: {
            "active": True,
            "iss": "https://introspect.test.example",
            "aud": RESOURCE,
            "sub": "user-1",
            "client_id": "agent-1",
            "jti": "tok-1",
            "iat": NOW - 10,
            "exp": NOW + 600,
            "scope": f"{QUALIFIER}todo:read todo:read {QUALIFIER} todo:write",
        },
        clock=fixed_clock(NOW * 1000),
    )
    result = await verifier.verify("opaque-token")
    assert isinstance(result, TokenVerified), result
    assert result.credentials.scopes == ("todo:read", "todo:write")


def test_a_qualifier_of_255_characters_is_kept() -> None:
    qualifier = "q" * 255
    assert create_token_rules(RESOURCE, scope_qualifier=qualifier).scope_qualifier == qualifier


def test_an_introspection_verifier_with_another_qualifier_is_refused() -> None:
    inner = create_introspection_verifier(
        "https://introspect.test.example",
        create_token_rules(RESOURCE),
        lambda _token: {"active": False},
    )
    with pytest.raises(ValueError, match=r"another audience, binding requirement or scope"):
        JwtVerifier(
            create_token_rules(RESOURCE, scope_qualifier=QUALIFIER),
            [
                JwtIssuer(
                    issuer=ISSUER,
                    alias="test-as",
                    algorithms=("RS256",),
                    keys=jwks_key_source(JWKS),
                )
            ],
            introspection=inner,
        )


def _auth(
    verifier_qualifier: str | None, auth_qualifier: str | None = None, **options: Any
) -> McpAuthOptions:
    return McpAuthOptions(
        resource=RESOURCE,
        authorization_servers=[ISSUER],
        scopes_supported=["todo:read", "todo:write"],
        verifier=_verifier(None, qualifier=verifier_qualifier),
        on_refusal=lambda _refusal: None,
        scope_qualifier=auth_qualifier,
        **options,
    )


def test_the_server_takes_the_verifiers_qualifier_by_default() -> None:
    server = create_server("default-qualifier", auth=_auth(QUALIFIER))
    assert server._auth_layer is not None
    assert server._auth_layer.protected_resource.scope_qualifier == QUALIFIER


@pytest.mark.parametrize(
    ("verifier_qualifier", "auth_qualifier"),
    [(None, QUALIFIER), (QUALIFIER, "api://other/")],
)
def test_the_server_refuses_a_qualifier_the_verifier_does_not_strip(
    verifier_qualifier: str | None, auth_qualifier: str
) -> None:
    with pytest.raises(ValueError, match=r"the verifier strips the scope qualifier"):
        create_server("disagreeing", auth=_auth(verifier_qualifier, auth_qualifier))


# ── Published scopes ───────────────────────────────────────────────────────────


def test_a_resource_publishes_its_scopes_qualified_and_keeps_them_bare() -> None:
    resource = create_protected_resource(
        RESOURCE, [ISSUER], scopes_supported=["todo:read"], scope_qualifier=QUALIFIER
    )
    assert resource.scopes_supported == ("todo:read",)
    assert resource.document()["scopes_supported"] == [f"{QUALIFIER}todo:read"]
    assert f'scope="{QUALIFIER}todo:read"' in resource.unauthorized_challenge(False)
    assert resource.published_scopes(["todo:admin", "not a scope"]) == [f"{QUALIFIER}todo:admin"]


def test_a_hosts_own_challenge_names_the_missing_scopes_qualified() -> None:
    resource = create_protected_resource(RESOURCE, [ISSUER], scope_qualifier=QUALIFIER)
    response = forbidden_response(
        resource, ["todo:admin"], challenge=ScopeChallenge("Corp", {"realm": "todo"})
    )
    assert response.headers["WWW-Authenticate"] == (
        f'Corp realm="todo", error="insufficient_scope", scope="{QUALIFIER}todo:admin"'
    )


def test_an_insufficient_scope_error_names_its_details_scopes_on_the_wire() -> None:
    error = CommandError(
        code=ErrorCodes.INSUFFICIENT_SCOPE,
        message="missing",
        details={"scopes": [f"{QUALIFIER}todo:admin"]},
    )
    assert insufficient_scope_scopes(error, ["todo:admin"]) == [f"{QUALIFIER}todo:admin"]
    bare = CommandError(code=ErrorCodes.INSUFFICIENT_SCOPE, message="missing")
    assert insufficient_scope_scopes(bare, ["todo:admin"]) == ["todo:admin"]


class _ListInput(BaseModel):
    list: str = Field(default="archive")


def _qualified_server():
    server = create_server(
        "qualified",
        clock=fixed_clock(NOW * 1000),
        auth=_auth(QUALIFIER, required_scopes=["todo:read"]),
    )

    @server.command(
        name="todo-purge",
        description="Purge todos",
        scopes=["todo:admin"],
        expose=ExposeOptions(mcp=True),
    )
    async def todo_purge(_input: Any, _ctx: CommandContext):
        return success({"purged": True})

    @server.command(
        name="todo-archive",
        description="Read archived todos",
        input_schema=_ListInput,
        scopes=["todo:read"],
        expose=ExposeOptions(mcp=True),
    )
    async def todo_archive(inp: _ListInput, _ctx: CommandContext):
        return success({"list": inp.list})

    @server.command(
        name="report-build",
        description="Build a report",
        task="required",
        scopes=["report:run"],
        expose=ExposeOptions(mcp=True),
    )
    async def report_build(_input: Any, _ctx: CommandContext):
        return success({"report": True})

    return server


class _ArchiveResolver:
    """Needs ``todo:archive`` for the archive list, which Pydantic fills in after pre-dispatch."""

    def resolve(self, command: str, input: Any, credentials: Any) -> Any:
        from afd.server import ScopeMissing

        archive = isinstance(input, dict) and input.get("list") == "archive"
        if archive and "todo:archive" not in credentials.scopes:
            return ScopeMissing(("todo:archive",))
        return "allowed"

    def visible(self, _command: str, _credentials: Any) -> bool:
        return True


@asynccontextmanager
async def _client(server: Any):
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://127.0.0.1:8000"
        ) as client:
            yield client


def _headers(method: str, name: str, token: str | None) -> dict[str, str]:
    headers = {**MODERN_HEADERS, "Mcp-Method": method, "Mcp-Name": name}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _rpc(method: str, params: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}


def _token(scope: str) -> str:
    return _sign(_rfc9068_claims(scope=scope))


@pytest.mark.asyncio
async def test_every_scope_the_server_publishes_is_qualified() -> None:
    server = _qualified_server()
    async with _client(server) as client:
        metadata = await client.get("/.well-known/oauth-protected-resource/mcp")
        assert metadata.json()["scopes_supported"] == [
            f"{QUALIFIER}todo:read",
            f"{QUALIFIER}todo:write",
        ]

        call = _rpc("tools/call", {"name": "todo-purge", "arguments": {}, "_meta": MODERN_META})
        unauthorized = await client.post(
            "/mcp", json=call, headers=_headers("tools/call", "todo-purge", None)
        )
        assert unauthorized.status_code == 401
        assert unauthorized.headers["www-authenticate"] == (
            f'Bearer resource_metadata="{METADATA_URL}", '
            f'scope="{QUALIFIER}todo:read {QUALIFIER}todo:write"'
        )

        # A qualified grant is read bare, so it passes the bare required scope.
        forbidden = await client.post(
            "/mcp",
            json=call,
            headers=_headers("tools/call", "todo-purge", _token(f"{QUALIFIER}todo:read")),
        )
        assert forbidden.status_code == 403
        assert forbidden.headers["www-authenticate"] == (
            f'Bearer error="insufficient_scope", scope="{QUALIFIER}todo:admin", '
            f'resource_metadata="{METADATA_URL}"'
        )
        assert forbidden.json() == {
            "error": "INSUFFICIENT_SCOPE",
            "suggestion": (
                f"Obtain a token for {RESOURCE} that also grants {QUALIFIER}todo:admin, then retry."
            ),
        }


@pytest.mark.parametrize("strategy", ["individual", "grouped", "hybrid"])
@pytest.mark.asyncio
async def test_tool_metadata_names_scopes_qualified(strategy: str) -> None:
    """M6 "Tool metadata": tools/list ``_meta.scopes`` (and a grouped tool's actions),
    afd-detail and afd-help name each scope qualified, as the 403 asks for it; the decision
    still reads the declaration bare."""
    server = create_server(
        "qualified-meta",
        clock=fixed_clock(NOW * 1000),
        auth=_auth(QUALIFIER),
        tool_strategy=strategy,
        bootstrap=True,
        **({"first_class_tools": ["todo-purge"]} if strategy == "hybrid" else {}),
    )

    @server.command(
        name="todo-purge",
        description="Purge todos",
        scopes=["todo:admin", "todo:read"],
        expose=ExposeOptions(mcp=True),
    )
    async def todo_purge(_input: Any, _ctx: CommandContext):
        return success({"purged": True})

    qualified = [f"{QUALIFIER}todo:admin", f"{QUALIFIER}todo:read"]
    tools = {tool["name"]: tool for tool in server.get_tool_definitions()}
    if strategy in ("individual", "hybrid"):
        assert tools["todo-purge"]["_meta"]["scopes"] == qualified
    else:
        actions = {entry["command"]: entry for entry in tools["todo"]["_meta"]["actions"]}
        assert actions["todo-purge"]["scopes"] == qualified

    detail = await server.call_tool("afd-detail", {"command": ["todo-purge", "afd-help"]})
    entries = {entry["name"]: entry for entry in detail.data}
    assert entries["todo-purge"]["scopes"] == qualified
    assert "scopes" not in entries["afd-help"]
    for fmt in ("brief", "full"):
        help_res = await server.call_tool("afd-help", {"format": fmt})
        by_name = {command.name: command for command in help_res.data.commands}
        assert by_name["todo-purge"].scopes == qualified
        assert by_name["afd-help"].scopes is None

    # The declaration and the decision stay bare: a qualified grant of both runs the call.
    assert [*server.registry.get("todo-purge").scopes] == ["todo:admin", "todo:read"]
    async with _client(server) as client:
        call = _rpc("tools/call", {"name": "todo-purge", "arguments": {}, "_meta": MODERN_META})
        token = _token(" ".join(qualified))
        res = await client.post(
            "/mcp", json=call, headers=_headers("tools/call", "todo-purge", token)
        )
        assert res.status_code == 200, res.text
        assert json.loads(res.json()["result"]["content"][0]["text"])["success"] is True
        listed = await client.post(
            "/mcp",
            json=_rpc("tools/list", {"_meta": MODERN_META}),
            headers=_headers("tools/list", "", token),
        )
        assert listed.status_code == 200, listed.text
        wire = {tool["name"]: tool for tool in listed.json()["result"]["tools"]}
        if strategy in ("individual", "hybrid"):
            assert wire["todo-purge"]["_meta"]["scopes"] == qualified


def test_tool_metadata_stays_bare_without_a_qualifier() -> None:
    server = create_server("bare-meta", auth=_auth(None), tool_strategy="individual")

    @server.command(
        name="todo-purge",
        description="Purge todos",
        scopes=["todo:admin"],
        expose=ExposeOptions(mcp=True),
    )
    async def todo_purge(_input: Any, _ctx: CommandContext):
        return success({"purged": True})

    tools = {tool["name"]: tool for tool in server.get_tool_definitions()}
    assert tools["todo-purge"]["_meta"]["scopes"] == ["todo:admin"]


@pytest.mark.asyncio
async def test_an_insufficient_scope_result_names_its_scopes_qualified() -> None:
    server = create_server(
        "qualified-resolver",
        clock=fixed_clock(NOW * 1000),
        auth=_auth(QUALIFIER, resolver=_ArchiveResolver()),
    )

    @server.command(
        name="todo-archive",
        description="Read archived todos",
        input_schema=_ListInput,
        expose=ExposeOptions(mcp=True),
    )
    async def todo_archive(inp: _ListInput, _ctx: CommandContext):
        return success({"list": inp.list})

    async with _client(server) as client:
        res = await client.post(
            "/mcp",
            json=_rpc(
                "tools/call", {"name": "todo-archive", "arguments": {}, "_meta": MODERN_META}
            ),
            headers=_headers("tools/call", "todo-archive", _token("todo:read")),
        )
        assert res.status_code == 200
        payload = json.loads(res.json()["result"]["content"][0]["text"])
        assert payload["success"] is False
        assert payload["error"]["code"] == "INSUFFICIENT_SCOPE"
        assert payload["error"]["details"] == {"scopes": [f"{QUALIFIER}todo:archive"]}
        assert f"{QUALIFIER}todo:archive" in payload["error"]["suggestion"]


def test_the_servers_json_rpc_error_names_its_scopes_qualified() -> None:
    """The builder ``tools/list`` and the relay use when a request lacks a required scope."""
    server = _qualified_server()
    credentials = Credentials(
        issuer=ISSUER,
        subject="user-1",
        client_id="agent-1",
        scopes=(),
        resource=RESOURCE,
        expires_at=NOW + 600,
        issued_at=NOW - 10,
    )
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/mcp",
        "headers": [(b"content-type", b"application/json")],
        "query_string": b"",
    }
    with server.admit(scope, credentials):
        view = server._current_scope_view()
        assert view is not None
        decision = view.decide_request()
        assert decision != "proceed"
        error = server._insufficient_scope_rpc_error(view, decision.forbidden)
    assert error.error.data["scopes"] == [f"{QUALIFIER}todo:read"]
    assert f"{QUALIFIER}todo:read" in error.error.data["suggestion"]


@pytest.mark.asyncio
async def test_a_tasks_insufficient_scope_error_names_its_scopes_qualified() -> None:
    server = _qualified_server()
    runner = _token("todo:read report:run")
    reader = _token("todo:read")
    async with _client(server) as client:
        start = await client.post(
            "/mcp",
            json=_rpc("tools/call", {"name": "report-build", "arguments": {}, "_meta": TASK_META}),
            headers=_headers("tools/call", "report-build", runner),
        )
        assert start.status_code == 200, start.text
        task_id = start.json()["result"]["taskId"]

        res = await client.post(
            "/mcp",
            json=_rpc("tasks/get", {"taskId": task_id, "_meta": TASK_META}),
            headers=_headers("tasks/get", task_id, reader),
        )
        error = res.json()["error"]
        assert error["data"]["code"] == "INSUFFICIENT_SCOPE"
        assert error["data"]["scopes"] == [f"{QUALIFIER}report:run"]
