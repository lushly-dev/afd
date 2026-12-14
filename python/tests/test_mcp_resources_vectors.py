"""Conformance and protocol tests for MCP resources & skills (``spec/mcp-resources.md``).

Loads ``spec/vectors/mcp-resources.json`` and runs every vector over Streamable HTTP (modern 2026-07-28
and legacy 2025-11-25) and over in-process MCP streams (stdio transport wire format, both eras).
"""

from __future__ import annotations

import base64
from collections.abc import Sequence
from typing import Any

import pytest

pytest.importorskip("mcp")


from afd import success  # noqa: E402
from afd.server import (  # noqa: E402
    MCP_APP_MIME_TYPE,
    McpAuthOptions,
    ResourceContents,
    ResourceEntry,
    ResourceTemplate,
    Skill,
    SkillCatalog,
    TokenRefused,
    create_server,
    sha256_digest,
)
from tests.vector_support import (  # noqa: E402
    LEGACY,
    http_client,
    legacy_session,
    load,
    modern_meta,
    post_legacy,
    post_modern,
    stream_session,
)


def _catalog_from_spec(
    skills_spec: list[dict[str, Any]], *, directory_read: bool = False
) -> SkillCatalog:
    skills: list[Skill] = []
    for item in skills_spec:
        files: dict[str, str | bytes] = {}
        for f in item["files"]:
            if "text" in f:
                files[f["path"]] = f["text"]
            else:
                files[f["path"]] = base64.b64decode(f["base64"])
        skills.append(Skill(path=item["path"], files=files))
    return SkillCatalog(skills, directory_read=directory_read)


# ── Spec vector tests (catalogFailures + full catalog over HTTP & stdio, both eras) ───


def test_spec_catalog_failure_vectors():
    vectors = load("mcp-resources.json")
    for case in vectors["catalogFailures"]:
        with pytest.raises(ValueError) as exc_info:
            _catalog_from_spec(case["skills"])
        assert case["entry"] in str(exc_info.value), (
            f"case {case['name']!r}: expected {case['entry']!r} in {str(exc_info.value)!r}"
        )


async def test_spec_catalog_vectors_modern_http():
    vectors = load("mcp-resources.json")
    cat_spec = vectors["catalog"]
    server = create_server("vec-modern", skills=_catalog_from_spec(cat_spec["skills"]))

    async with http_client(server, stateless=True) as http:
        _, discover = await post_modern(http, "server/discover")
        caps = discover["result"]["capabilities"]
        assert "resources" in caps
        assert caps["resources"].get("subscribe") is not True
        assert caps["resources"].get("listChanged") is not True
        assert "prompts" not in caps
        assert caps["extensions"]["io.modelcontextprotocol/skills"] == {}

        _, skills_list = await post_modern(http, "skills/list", include_mcp_name=False)
        assert skills_list["result"]["skills"] == cat_spec["skillsList"]["skills"]
        assert skills_list["result"]["ttlMs"] == 300_000
        assert skills_list["result"]["cacheScope"] == "public"

        _, res_list = await post_modern(http, "resources/list")
        assert res_list["result"]["resources"] == cat_spec["resourcesList"]["resources"]
        assert res_list["result"]["ttlMs"] == 300_000
        assert res_list["result"]["cacheScope"] == "public"

        for read_case in cat_spec["reads"]:
            _, res_read = await post_modern(http, "resources/read", {"uri": read_case["uri"]})
            assert res_read["result"]["contents"] == read_case["contents"]
            assert res_read["result"]["ttlMs"] == 300_000
            assert res_read["result"]["cacheScope"] == "public"

        for get_case in cat_spec["skillsGet"]:
            _, got = await post_modern(
                http, "skills/get", {"uri": get_case["uri"]}, include_mcp_name=False
            )
            assert (
                got["result"]["skill"]
                == cat_spec["skillsList"]["skills"][get_case["skillsListIndex"]]
            )
            assert got["result"]["ttlMs"] == 300_000
            assert got["result"]["cacheScope"] == "public"

        for err_case in cat_spec["errors"]:
            _, err_resp = await post_modern(
                http,
                err_case["method"],
                {"uri": err_case["uri"]},
                expected_status=None,
            )
            assert err_resp["error"]["code"] == err_case["code"]
            if not err_case.get("dataOptional") or "data" in err_resp["error"]:
                assert err_resp["error"]["data"]["uri"] == err_case["uri"]


async def test_spec_catalog_vectors_legacy_http():
    vectors = load("mcp-resources.json")
    cat_spec = vectors["catalog"]
    server = create_server("vec-legacy", skills=_catalog_from_spec(cat_spec["skills"]))

    async with http_client(server, stateless=False) as http:
        session_id, init_result = await legacy_session(http)
        caps = init_result["capabilities"]
        assert "resources" in caps
        assert caps["resources"].get("subscribe") is not True
        assert caps["resources"].get("listChanged") is not True
        assert "prompts" not in caps
        assert caps["extensions"]["io.modelcontextprotocol/skills"] == {}

        # Omitted params (None) must succeed on legacy HTTP list calls.
        skills_list = await post_legacy(http, session_id, "skills/list")
        assert skills_list["result"]["skills"] == cat_spec["skillsList"]["skills"]
        assert "ttlMs" not in skills_list["result"]

        res_list = await post_legacy(http, session_id, "resources/list")
        assert res_list["result"]["resources"] == cat_spec["resourcesList"]["resources"]

        tmpl_list = await post_legacy(http, session_id, "resources/templates/list")
        assert tmpl_list["result"]["resourceTemplates"] == []

        # Explicit null cursor must be refused with -32602 on legacy era too.
        for method in ("resources/list", "resources/templates/list", "skills/list"):
            null_cursor = await post_legacy(http, session_id, method, {"cursor": None})
            assert null_cursor["error"]["code"] == -32602

        for read_case in cat_spec["reads"]:
            res_read = await post_legacy(
                http, session_id, "resources/read", {"uri": read_case["uri"]}
            )
            assert res_read["result"]["contents"] == read_case["contents"]

        for get_case in cat_spec["skillsGet"]:
            got = await post_legacy(http, session_id, "skills/get", {"uri": get_case["uri"]})
            assert (
                got["result"]["skill"]
                == cat_spec["skillsList"]["skills"][get_case["skillsListIndex"]]
            )

        for err_case in cat_spec["errors"]:
            err_resp = await post_legacy(
                http, session_id, err_case["method"], {"uri": err_case["uri"]}
            )
            assert err_resp["error"]["code"] == err_case["code"]
            if not err_case.get("dataOptional"):
                assert err_resp["error"]["data"]["uri"] == err_case["uri"]


async def test_spec_catalog_vectors_stdio_both_eras():
    vectors = load("mcp-resources.json")
    cat_spec = vectors["catalog"]

    # Modern era over stdio streams (server/discover, no initialize).
    server_modern = create_server("vec-stdio-modern", skills=_catalog_from_spec(cat_spec["skills"]))
    async with stream_session(server_modern) as (send, _notify):
        discover = await send("server/discover", {"_meta": modern_meta()}, req_id=1)
        caps = discover["result"]["capabilities"]
        assert "resources" in caps and "prompts" not in caps
        assert caps["extensions"]["io.modelcontextprotocol/skills"] == {}

        sl = await send("skills/list", {"_meta": modern_meta()}, req_id=2)
        assert sl["result"]["skills"] == cat_spec["skillsList"]["skills"]
        assert sl["result"]["ttlMs"] == 300_000
        assert sl["result"]["cacheScope"] == "public"

        rl = await send("resources/list", {"_meta": modern_meta()}, req_id=3)
        assert rl["result"]["resources"] == cat_spec["resourcesList"]["resources"]
        assert rl["result"]["ttlMs"] == 300_000

        for idx, read_case in enumerate(cat_spec["reads"], start=10):
            rr = await send(
                "resources/read", {"uri": read_case["uri"], "_meta": modern_meta()}, req_id=idx
            )
            assert rr["result"]["contents"] == read_case["contents"]
            assert rr["result"]["ttlMs"] == 300_000

        for idx, get_case in enumerate(cat_spec["skillsGet"], start=20):
            got = await send(
                "skills/get", {"uri": get_case["uri"], "_meta": modern_meta()}, req_id=idx
            )
            assert (
                got["result"]["skill"]
                == cat_spec["skillsList"]["skills"][get_case["skillsListIndex"]]
            )
            assert got["result"]["ttlMs"] == 300_000

        for idx, err_case in enumerate(cat_spec["errors"], start=30):
            er = await send(
                err_case["method"], {"uri": err_case["uri"], "_meta": modern_meta()}, req_id=idx
            )
            assert er["error"]["code"] == err_case["code"]
            if not err_case.get("dataOptional") or "data" in er["error"]:
                assert er["error"]["data"]["uri"] == err_case["uri"]

    # Legacy era over stdio streams (initialize + notifications/initialized).
    server_legacy = create_server("vec-stdio-legacy", skills=_catalog_from_spec(cat_spec["skills"]))
    async with stream_session(server_legacy) as (send, notify):
        init = await send(
            "initialize",
            {
                "protocolVersion": LEGACY,
                "capabilities": {},
                "clientInfo": {"name": "stdio-legacy", "version": "0"},
            },
            req_id=1,
        )
        caps = init["result"]["capabilities"]
        assert "resources" in caps and "prompts" not in caps
        assert caps["extensions"]["io.modelcontextprotocol/skills"] == {}
        await notify("notifications/initialized")

        # Omitted params work on legacy stdio.
        sl = await send("skills/list", req_id=2)
        assert sl["result"]["skills"] == cat_spec["skillsList"]["skills"]

        rl = await send("resources/list", req_id=3)
        assert rl["result"]["resources"] == cat_spec["resourcesList"]["resources"]

        for idx, read_case in enumerate(cat_spec["reads"], start=10):
            rr = await send("resources/read", {"uri": read_case["uri"]}, req_id=idx)
            assert rr["result"]["contents"] == read_case["contents"]

        for idx, get_case in enumerate(cat_spec["skillsGet"], start=20):
            got = await send("skills/get", {"uri": get_case["uri"]}, req_id=idx)
            assert (
                got["result"]["skill"]
                == cat_spec["skillsList"]["skills"][get_case["skillsListIndex"]]
            )

        for idx, err_case in enumerate(cat_spec["errors"], start=30):
            er = await send(err_case["method"], {"uri": err_case["uri"]}, req_id=idx)
            assert er["error"]["code"] == err_case["code"]
            if not err_case.get("dataOptional") or "data" in er["error"]:
                assert er["error"]["data"]["uri"] == err_case["uri"]


# ── R1: default server omits resources & prompts on both eras ─────────────────────────


async def test_default_server_omits_resources_and_prompts_capabilities():
    server = create_server("plain-server")

    @server.command(name="demo-ping", description="Ping")
    async def ping(_input: Any) -> Any:
        return success({"pong": True})

    async with http_client(server, stateless=True) as http:
        _, disc = await post_modern(http, "server/discover")
        caps = disc["result"]["capabilities"]
        assert "resources" not in caps
        assert "prompts" not in caps
        assert "extensions" not in caps or "io.modelcontextprotocol/skills" not in (
            caps.get("extensions") or {}
        )
        # skills/list and skills/get return -32601 when no catalog is attached.
        _, sl = await post_modern(http, "skills/list", expected_status=None)
        assert sl["error"]["code"] == -32601
        _, sg = await post_modern(
            http, "skills/get", {"uri": "skill://x/SKILL.md"}, expected_status=None
        )
        assert sg["error"]["code"] == -32601

    async with http_client(server, stateless=False) as http:
        _, init_res = await legacy_session(http)
        caps = init_res["capabilities"]
        assert "resources" not in caps
        assert "prompts" not in caps


# ── R2–R6: provider entries, order, ui://, templates, subscribe, Mcp-Name, contexts ──


def test_r2_entry_validation_failures():
    with pytest.raises(ValueError, match="relative/path"):
        create_server("bad", resources=[ResourceEntry(uri="relative/path", name="bad")])
    with pytest.raises(ValueError, match="app://dup"):
        create_server(
            "bad",
            resources=[
                ResourceEntry(uri="app://dup", name="a"),
                ResourceEntry(uri="app://dup", name="b"),
            ],
        )
    with pytest.raises(ValueError, match="app://empty"):
        create_server("bad", resources=[ResourceEntry(uri="app://empty", name="")])
    with pytest.raises(ValueError, match="skill://"):
        create_server("bad", resources=[ResourceEntry(uri="skill://foo/SKILL.md", name="s")])
    with pytest.raises(ValueError, match="ui://"):
        create_server(
            "bad",
            resources=[ResourceEntry(uri="ui://view/app.html", name="view", mime_type="text/html")],
        )
    with pytest.raises(ValueError, match="ui"):
        create_server(
            "bad",
            resources=[
                ResourceEntry(
                    uri="app://x",
                    name="x",
                    meta={"ui": {"resourceUri": "ui://view/app.html"}},
                )
            ],
        )
    with pytest.raises(ValueError, match="size"):
        create_server(
            "bad",
            resources=[ResourceEntry(uri="app://x", name="x", size=99, content="hello")],
        )
    with pytest.raises(ValueError, match="app://%ZZ"):
        create_server("bad", resources=[ResourceEntry(uri="app://%ZZ", name="bad-pct")])
    with pytest.raises(ValueError, match="invalid MCP resource fields"):
        create_server("bad", resources=[ResourceEntry(uri="app://x", name="x", icons=[{}])])
    with pytest.raises(ValueError, match="invalid MCP resource fields"):
        create_server(
            "bad",
            resources=[ResourceEntry(uri="app://x", name="x", annotations={"priority": 2})],
        )


_GOOD_ICON = {"src": "https://example.com/a.png"}
_EMPTY_SRC = "icons[0].src must be a non-empty string (a URI)"
_EMPTY_LAST_MODIFIED = "annotations.lastModified must be a non-empty string (an ISO 8601 timestamp)"
# The cases C++ (validate_icons, validate_annotations) and Rust (#5127) refuse, which the MCP SDK's
# models accept (#5123 empty strings, #5156 explicit null in optional fields). The check reads the
# validated model and its model_fields_set, so coerced and aliased forms count too.
_INVALID_METADATA_CASES = [
    pytest.param({"icons": ({"src": ""},)}, _EMPTY_SRC, id="icons-tuple"),
    pytest.param({"icons": [{"src": b""}]}, _EMPTY_SRC, id="src-bytes"),
    pytest.param(
        {"annotations": {"lastModified": b""}}, _EMPTY_LAST_MODIFIED, id="last-modified-bytes"
    ),
    ({"icons": [{"src": ""}]}, _EMPTY_SRC),
    ({"icons": [_GOOD_ICON, {"src": "", "theme": "dark"}]}, _EMPTY_SRC.replace("[0]", "[1]")),
    ({"annotations": {"lastModified": ""}}, _EMPTY_LAST_MODIFIED),
    ({"annotations": {"last_modified": ""}}, _EMPTY_LAST_MODIFIED),
    pytest.param(
        {"icons": [{**_GOOD_ICON, "mimeType": None}]},
        "icons[0].mimeType must not be null",
        id="icon-mimeType-null",
    ),
    pytest.param(
        {"icons": [{**_GOOD_ICON, "mime_type": None}]},
        "icons[0].mimeType must not be null",
        id="icon-mime_type-null",
    ),
    pytest.param(
        {"icons": [{**_GOOD_ICON, "sizes": None}]},
        "icons[0].sizes must not be null",
        id="icon-sizes-null",
    ),
    pytest.param(
        {"icons": [{**_GOOD_ICON, "theme": None}]},
        "icons[0].theme must not be null",
        id="icon-theme-null",
    ),
    pytest.param(
        {"icons": [_GOOD_ICON, {**_GOOD_ICON, "theme": None}]},
        "icons[1].theme must not be null",
        id="second-icon-theme-null",
    ),
    pytest.param(
        {"icons": ({**_GOOD_ICON, "sizes": None},)},
        "icons[0].sizes must not be null",
        id="icon-tuple-sizes-null",
    ),
    pytest.param(
        {"icons": [{**_GOOD_ICON, "mimeType": None, "mime_type": "image/png"}]},
        "icons[0].mimeType must not be null",
        id="icon-alias-null-wins",
    ),
    pytest.param(
        {"annotations": {"audience": None}},
        "annotations.audience must not be null",
        id="annotations-audience-null",
    ),
    pytest.param(
        {"annotations": {"priority": None}},
        "annotations.priority must not be null",
        id="annotations-priority-null",
    ),
    pytest.param(
        {"annotations": {"lastModified": None}},
        "annotations.lastModified must not be null",
        id="annotations-lastModified-null",
    ),
    pytest.param(
        {"annotations": {"last_modified": None}},
        "annotations.lastModified must not be null",
        id="annotations-last_modified-null",
    ),
    pytest.param(
        {"annotations": {"lastModified": None, "last_modified": "2026-12-14T00:00:00Z"}},
        "annotations.lastModified must not be null",
        id="annotations-alias-null-wins",
    ),
]
_VALID_METADATA_CONTROLS = [
    {"icons": [_GOOD_ICON]},
    {"icons": [{"src": "data:image/png;base64,AA=="}]},
    {"annotations": {}},
    {"annotations": {"lastModified": "2026-12-14T00:00:00Z"}},
    # The SDK resolves the wire alias first, so the valid value is what is served.
    pytest.param(
        {"annotations": {"lastModified": "2026-12-14T00:00:00Z", "last_modified": ""}},
        id="alias-wins",
    ),
    pytest.param(
        {"annotations": {"lastModified": "2026-12-14T00:00:00Z", "last_modified": None}},
        id="annotations-alias-valid-over-snake-null",
    ),
    pytest.param(
        {"icons": [{**_GOOD_ICON, "mimeType": "image/png", "mime_type": None}]},
        id="icon-alias-valid-over-snake-null",
    ),
    {
        "icons": [{**_GOOD_ICON, "mimeType": "image/png", "sizes": ["48x48"], "theme": "light"}],
        "annotations": {
            "audience": ["user"],
            "priority": 0.5,
            "lastModified": "2026-12-14T00:00:00Z",
        },
    },
    {"icons": [_GOOD_ICON], "annotations": {"lastModified": "2026-12-14T00:00:00Z"}},
]


class _TemplatesOnly:
    def __init__(self, templates: list[ResourceTemplate]) -> None:
        self.templates = templates

    def list(self) -> Sequence[ResourceEntry]:
        return []


@pytest.mark.parametrize(("fields", "reason"), _INVALID_METADATA_CASES)
def test_invalid_icon_and_annotation_metadata_name_the_uri_and_template(
    fields: dict[str, Any], reason: str
) -> None:
    entry = ResourceEntry(uri="app://x", name="x", **fields)
    with pytest.raises(ValueError) as entry_error:
        create_server("bad", resources=[entry])
    assert str(entry_error.value) == f'resource "app://x": invalid MCP resource fields: {reason}'

    template = ResourceTemplate(uri_template="notes://image/{id}", name="image", **fields)
    with pytest.raises(ValueError) as template_error:
        create_server("bad", resources=_TemplatesOnly([template]))
    assert str(template_error.value) == (
        f'resource template "notes://image/{{id}}": invalid MCP resource template fields: {reason}'
    )


def test_invalid_icon_and_annotation_metadata_refused_as_sdk_models() -> None:
    import mcp_types as types

    with pytest.raises(ValueError, match=r"icons\[0\]\.src must be a non-empty string"):
        create_server(
            "bad", resources=[ResourceEntry(uri="app://x", name="x", icons=[types.Icon(src="")])]
        )
    with pytest.raises(ValueError, match="annotations.lastModified must be a non-empty"):
        create_server(
            "bad",
            resources=_TemplatesOnly(
                [
                    ResourceTemplate(
                        uri_template="notes://image/{id}",
                        name="image",
                        annotations=types.Annotations(last_modified=""),  # type: ignore[arg-type]
                    )
                ]
            ),
        )
    # Explicit None on pre-built SDK models survives copy.deepcopy and revalidation (#5156).
    bad_icon = types.Icon(src="https://example.com/a.png", mime_type=None)
    bad_ann = types.Annotations(last_modified=None)
    for fields, reason in (
        ({"icons": [bad_icon]}, "icons[0].mimeType must not be null"),
        ({"annotations": bad_ann}, "annotations.lastModified must not be null"),
    ):
        with pytest.raises(ValueError) as entry_err:
            create_server("bad", resources=[ResourceEntry(uri="app://x", name="x", **fields)])
        assert str(entry_err.value) == f'resource "app://x": invalid MCP resource fields: {reason}'
        with pytest.raises(ValueError) as tmpl_err:
            create_server(
                "bad",
                resources=_TemplatesOnly(
                    [ResourceTemplate(uri_template="notes://image/{id}", name="image", **fields)]
                ),
            )
        assert str(tmpl_err.value) == (
            'resource template "notes://image/{id}": '
            f"invalid MCP resource template fields: {reason}"
        )


@pytest.mark.parametrize("fields", _VALID_METADATA_CONTROLS)
def test_valid_icon_and_annotation_metadata_are_accepted(fields: dict[str, Any]) -> None:
    create_server("ok", resources=[ResourceEntry(uri="app://x", name="x", **fields)])
    create_server(
        "ok",
        resources=_TemplatesOnly(
            [ResourceTemplate(uri_template="notes://image/{id}", name="image", **fields)]
        ),
    )


async def test_omitted_metadata_fields_preserved_and_runtime_null_refused() -> None:
    import mcp_types as types

    class _Provider:
        def __init__(self) -> None:
            self.emit_null = False
            self.templates = [
                ResourceTemplate(
                    uri_template="notes://dict/{id}",
                    name="dict-tmpl",
                    icons=[_GOOD_ICON],
                    annotations={},
                ),
                ResourceTemplate(
                    uri_template="notes://model/{id}",
                    name="model-tmpl",
                    icons=[types.Icon(src="https://example.com/a.png")],
                    annotations=types.Annotations(),  # type: ignore[arg-type]
                ),
            ]

        def list(self) -> Sequence[ResourceEntry]:
            if self.emit_null:
                return [
                    ResourceEntry(uri="app://null", name="null", annotations={"priority": None})
                ]
            return [
                ResourceEntry(uri="app://dict", name="dict", icons=[_GOOD_ICON], annotations={}),
                ResourceEntry(
                    uri="app://model",
                    name="model",
                    icons=[types.Icon(src="https://example.com/a.png")],
                    annotations=types.Annotations(),  # type: ignore[arg-type]
                ),
            ]

    provider = _Provider()
    server = create_server("omitted-fields", resources=provider)
    async with http_client(server, stateless=True) as http:
        _, rl = await post_modern(http, "resources/list")
        assert rl["result"]["resources"] == [
            {"uri": "app://dict", "name": "dict", "icons": [_GOOD_ICON], "annotations": {}},
            {"uri": "app://model", "name": "model", "icons": [_GOOD_ICON], "annotations": {}},
        ]
        _, tl = await post_modern(http, "resources/templates/list")
        assert tl["result"]["resourceTemplates"] == [
            {
                "uriTemplate": "notes://dict/{id}",
                "name": "dict-tmpl",
                "icons": [_GOOD_ICON],
                "annotations": {},
            },
            {
                "uriTemplate": "notes://model/{id}",
                "name": "model-tmpl",
                "icons": [_GOOD_ICON],
                "annotations": {},
            },
        ]

        # Runtime provider entry with an explicit null optional field is refused with -32603.
        provider.emit_null = True
        _, broken = await post_modern(http, "resources/list", expected_status=None)
        assert broken["error"]["code"] == -32603


async def test_provider_and_skills_order_ui_meta_templates_cursors_and_contexts():
    class _DynamicProvider:
        def __init__(self) -> None:
            self.break_list = False
            self.bad_size = False

        def list(self) -> Sequence[ResourceEntry]:
            if self.break_list:
                return [ResourceEntry(uri="not-a-uri", name="broken")]
            return [
                ResourceEntry(
                    uri="ui://hello/view.html",
                    name="hello-view",
                    title="Hello View",
                    mime_type=MCP_APP_MIME_TYPE,
                    size=11,
                    meta={"com.example/tag": "v1"},
                ),
                ResourceEntry(
                    uri="app://inline/doc",
                    name="inline-doc",
                    mime_type="text/plain",
                    content="hello world",
                ),
            ]

        async def read(self, uri: str) -> ResourceContents | None:
            if uri == "ui://hello/view.html":
                body = "<h1>hi!</h1>" if self.bad_size else "<h1>hi</h1>"
                return ResourceContents(
                    content=body,
                    mime_type=MCP_APP_MIME_TYPE,
                    meta={"ui": {"prefersBorder": True, "csp": {"connectDomains": []}}},
                )
            return None

    provider = _DynamicProvider()
    catalog = SkillCatalog(
        [
            Skill(
                path="hello",
                files={
                    "SKILL.md": "---\nname: hello\ndescription: Greets.\n---\nHi.\n",
                    "refs/note.md": "Note\n",
                },
            )
        ],
        directory_read=True,
    )
    hook_calls = 0

    def _hook(_req: Any, ctx: Any) -> Any:
        nonlocal hook_calls
        hook_calls += 1
        return ctx

    server = create_server(
        "full-resources",
        resources=provider,
        skills=catalog,
        contexts=[{"name": "alpha"}],
        context_hook=_hook,
        tools_list_ttl_ms=12_345,
    )

    async with http_client(server, stateless=True) as http:
        _, disc = await post_modern(http, "server/discover")
        assert disc["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/skills"] == {
            "directoryRead": True
        }

        # Provider entries come first, then skill files; dev.afd/context does not vary list or lower ttlMs.
        _, rl1 = await post_modern(http, "resources/list")
        _, rl2 = await post_modern(http, "resources/list", {"_meta": {"dev.afd/context": "alpha"}})
        assert rl1["result"]["resources"] == rl2["result"]["resources"]
        assert rl1["result"]["ttlMs"] == 12_345
        assert rl2["result"]["ttlMs"] == 12_345
        assert [r["uri"] for r in rl1["result"]["resources"]] == [
            "ui://hello/view.html",
            "app://inline/doc",
            "skill://hello/SKILL.md",
            "skill://hello/refs/note.md",
        ]
        inline_entry = rl1["result"]["resources"][1]
        assert inline_entry["size"] == 11
        assert inline_entry["_meta"]["dev.afd/digest"] == sha256_digest(b"hello world")

        # ui:// read carries _meta.ui.
        _, ui_read = await post_modern(http, "resources/read", {"uri": "ui://hello/view.html"})
        assert ui_read["result"]["contents"] == [
            {
                "uri": "ui://hello/view.html",
                "mimeType": MCP_APP_MIME_TYPE,
                "text": "<h1>hi</h1>",
                "_meta": {"ui": {"prefersBorder": True, "csp": {"connectDomains": []}}},
            }
        ]

        # Upfront content read works without provider.read.
        _, inline_read = await post_modern(http, "resources/read", {"uri": "app://inline/doc"})
        assert inline_read["result"]["contents"][0]["text"] == "hello world"

        # Directory read returns direct children with cache hints and needs no Mcp-Name.
        _, dir_res = await post_modern(
            http, "resources/directory/read", {"uri": "skill://hello"}, include_mcp_name=False
        )
        assert [c["uri"] for c in dir_res["result"]["resources"]] == [
            "skill://hello/SKILL.md",
            "skill://hello/refs",
        ]
        assert dir_res["result"]["resources"][0]["name"] == "hello"
        assert dir_res["result"]["ttlMs"] == 12_345
        assert dir_res["result"]["cacheScope"] == "public"

        # Unknown directory -> -32602.
        _, bad_dir = await post_modern(
            http,
            "resources/directory/read",
            {"uri": "skill://hello/nope"},
            include_mcp_name=False,
            expected_status=None,
        )
        assert bad_dir["error"]["code"] == -32602

        # Templates list is empty with hints; cursor is refused with -32602.
        _, tmpl = await post_modern(http, "resources/templates/list")
        assert tmpl["result"]["resourceTemplates"] == []
        assert tmpl["result"]["ttlMs"] == 12_345
        assert tmpl["result"]["cacheScope"] == "public"

        for method in ("resources/list", "resources/templates/list", "skills/list"):
            _, bad_cursor = await post_modern(http, method, {"cursor": "abc"}, expected_status=None)
            assert bad_cursor["error"]["code"] == -32602
            _, null_cursor = await post_modern(http, method, {"cursor": None}, expected_status=None)
            assert null_cursor["error"]["code"] == -32602

        # resources/subscribe -> -32601.
        _, sub = await post_modern(
            http, "resources/subscribe", {"uri": "app://inline/doc"}, expected_status=None
        )
        assert sub["error"]["code"] == -32601

        # Missing Mcp-Name on modern HTTP resources/read -> HTTP 400 -32020.
        status, missing_hdr = await post_modern(
            http,
            "resources/read",
            {"uri": "app://inline/doc"},
            include_mcp_name=False,
            expected_status=400,
        )
        assert status == 400
        assert missing_hdr["error"]["code"] == -32020

        # Mismatched Mcp-Name -> HTTP 400 -32020.
        status, bad_hdr = await post_modern(
            http,
            "resources/read",
            {"uri": "app://inline/doc"},
            headers={"Mcp-Name": "app://other"},
            expected_status=400,
        )
        assert status == 400
        assert bad_hdr["error"]["code"] == -32020

        # Provider list breaking R2 at runtime -> -32603.
        provider.break_list = True
        _, broken = await post_modern(http, "resources/list", expected_status=None)
        assert broken["error"]["code"] == -32603
        provider.break_list = False

        # Provider read returning wrong byte length for declared size -> -32603.
        provider.bad_size = True
        _, wrong_len = await post_modern(
            http, "resources/read", {"uri": "ui://hello/view.html"}, expected_status=None
        )
        assert wrong_len["error"]["code"] == -32603
        provider.bad_size = False

        # context_hook never ran for any resource or skill request (R4).
        assert hook_calls == 0


async def test_directory_read_off_returns_method_not_found():
    catalog = SkillCatalog(
        [Skill(path="hello", files={"SKILL.md": "---\nname: hello\ndescription: Hi.\n---\n"})],
        directory_read=False,
    )
    server = create_server("no-dir", skills=catalog)
    async with http_client(server, stateless=True) as http:
        _, resp = await post_modern(
            http, "resources/directory/read", {"uri": "skill://hello"}, expected_status=None
        )
        assert resp["error"]["code"] == -32601


async def test_contexts_do_not_lower_resources_ttl_to_zero():
    server = create_server(
        "ctx-ttl",
        contexts=[{"name": "alpha"}],
        resources=[ResourceEntry(uri="app://doc", name="doc", content="hi")],
    )
    async with http_client(server, stateless=True) as http:
        # tools/list ttlMs drops to 0 because grouped strategy varies by context...
        _, tl = await post_modern(http, "tools/list")
        assert tl["result"]["ttlMs"] == 0
        # ...but resources/list keeps the default 300,000 (R3).
        _, rl = await post_modern(http, "resources/list")
        assert rl["result"]["ttlMs"] == 300_000
        assert rl["result"]["cacheScope"] == "public"


async def test_provider_unlisted_binary_mapping_proxy_and_bad_content_type():
    from types import MappingProxyType

    class _Provider:
        def list(self) -> Sequence[ResourceEntry]:
            return [
                ResourceEntry(
                    uri="app://frozen",
                    name="frozen",
                    mime_type="text/plain",
                    meta=MappingProxyType({"com.example/k": "v"}),
                    content="ok",
                )
            ]

        def read(self, uri: str) -> ResourceContents | None:
            if uri == "app://unlisted/bin":
                return ResourceContents(
                    content=b"\xff\x00\xfe",
                    mime_type="application/octet-stream",
                    meta=MappingProxyType({"com.example/r": 1}),
                )
            if uri == "app://bad-type":
                return ResourceContents(content=1000)  # type: ignore[arg-type]
            return None

    server = create_server("edge-provider", resources=_Provider())
    async with http_client(server, stateless=True) as http:
        _, rl = await post_modern(http, "resources/list")
        assert rl["result"]["resources"][0]["_meta"]["com.example/k"] == "v"

        _, rr = await post_modern(http, "resources/read", {"uri": "app://unlisted/bin"})
        assert rr["result"]["contents"] == [
            {
                "uri": "app://unlisted/bin",
                "mimeType": "application/octet-stream",
                "blob": "/wD+",
                "_meta": {"com.example/r": 1},
            }
        ]

        _, bad = await post_modern(
            http, "resources/read", {"uri": "app://bad-type"}, expected_status=None
        )
        assert bad["error"]["code"] == -32603


async def test_auth_fails_closed_and_admits_verified_tokens_on_resources_and_skills():
    import time

    from afd.server import Credentials, TokenVerified

    refusals: list[str] = []
    now = int(time.time())

    class _Verifier:
        async def verify(self, token: str, _request: Any) -> Any:
            if token == "good-token":
                return TokenVerified(
                    credentials=Credentials(
                        issuer="https://auth.example.com",
                        subject="user-1",
                        client_id="client-1",
                        scopes=("read",),
                        resource="https://api.example.com/mcp",
                        issued_at=now - 60,
                        expires_at=now + 600,
                    )
                )
            return TokenRefused(rule="inactive")

    server = create_server(
        "authed-res",
        auth=McpAuthOptions(
            resource="https://api.example.com/mcp",
            authorization_servers=["https://auth.example.com"],
            verifier=_Verifier(),
            on_refusal=lambda r: refusals.append(r.rule),
        ),
        skills=SkillCatalog(
            [Skill(path="hello", files={"SKILL.md": "---\nname: hello\ndescription: Hi.\n---\n"})]
        ),
    )
    async with http_client(server, stateless=True) as http:
        # Missing token -> 401.
        for method in ("resources/list", "skills/list"):
            status, _ = await post_modern(http, method, expected_status=401)
            assert status == 401

        # Invalid token invokes verifier and fires on_refusal -> 401.
        status, _ = await post_modern(
            http,
            "resources/list",
            headers={"Authorization": "Bearer bad-token"},
            expected_status=401,
        )
        assert status == 401
        assert "inactive" in refusals

        # Valid token succeeds across resources/* and skills/*.
        auth_hdr = {"Authorization": "Bearer good-token"}
        _, rl = await post_modern(http, "resources/list", headers=auth_hdr)
        assert len(rl["result"]["resources"]) == 1
        _, sl = await post_modern(http, "skills/list", headers=auth_hdr)
        assert len(sl["result"]["skills"]) == 1
        _, rr = await post_modern(
            http, "resources/read", {"uri": "skill://hello/SKILL.md"}, headers=auth_hdr
        )
        assert "name: hello" in rr["result"]["contents"][0]["text"]
        _, sg = await post_modern(
            http, "skills/get", {"uri": "skill://hello/SKILL.md"}, headers=auth_hdr
        )
        assert sg["result"]["skill"]["uri"] == "skill://hello/SKILL.md"

    # Unadmitted non-HTTP dispatch without trusted_transport() fails closed with UNAUTHORIZED (M1).
    async with stream_session(server) as (send, _):
        for method, params in (
            ("resources/list", {"_meta": modern_meta()}),
            ("skills/list", {"_meta": modern_meta()}),
        ):
            resp = await send(method, params, req_id=1)
            assert resp["error"]["code"] == -32600
            assert resp["error"]["data"]["code"] == "UNAUTHORIZED"


# ── R5: resource templates (spec/vectors/mcp-resources.json) ─────────────────────────


def _template_from_spec(raw: dict[str, Any]) -> ResourceTemplate:
    return ResourceTemplate(
        uri_template=raw["uriTemplate"],
        name=raw["name"],
        title=raw.get("title"),
        description=raw.get("description"),
        icons=raw.get("icons"),
        annotations=raw.get("annotations"),
        mime_type=raw.get("mimeType"),
        meta=raw.get("_meta"),
    )


def test_spec_resource_template_validation_vectors():
    vectors = load("mcp-resources.json")
    cases = vectors["resourceTemplates"]
    assert len(cases) > 0

    class _Provider:
        def __init__(self, templates: Any) -> None:
            self.templates = templates

        def list(self) -> Sequence[ResourceEntry]:
            return []

    for case in cases:
        tmpl = _template_from_spec(case["template"])
        if case["allowed"]:
            create_server("tmpl-ok", resources=_Provider([tmpl]))
        else:
            with pytest.raises(ValueError) as exc_info:
                create_server("tmpl-bad", resources=_Provider([tmpl]))
            assert case["template"]["uriTemplate"] in str(exc_info.value), (
                f"case {case['name']!r}: expected {case['template']['uriTemplate']!r} "
                f"in {str(exc_info.value)!r}"
            )

    # Duplicate uriTemplate fails naming it.
    dup = _template_from_spec(cases[0]["template"])
    with pytest.raises(ValueError, match=r"notes://image/\{id\}"):
        create_server("tmpl-dup", resources=_Provider([dup, dup]))

    # Unpaired surrogate in uriTemplate is refused.
    with pytest.raises(ValueError, match="RFC 6570"):
        create_server(
            "tmpl-surrogate",
            resources=_Provider([ResourceTemplate(uri_template="notes://a\ud800/{id}", name="x")]),
        )

    # Non-sequence templates attribute is refused.
    with pytest.raises(ValueError, match="sequence"):
        create_server("tmpl-not-seq", resources=_Provider("notes://image/{id}"))


async def test_spec_resource_templates_listed_in_order_and_uri_read_both_eras():
    vectors = load("mcp-resources.json")
    allowed_raw = [case["template"] for case in vectors["resourceTemplates"] if case["allowed"]]
    binary = b"\xff\x00\xfe"

    class _TemplateProvider:
        def __init__(self, templates: list[ResourceTemplate]) -> None:
            self.templates = templates

        def list(self) -> Sequence[ResourceEntry]:
            return []

        def read(self, uri: str) -> ResourceContents | None:
            if uri == "notes://image/7":
                return ResourceContents(content=binary)
            return None

    mutable_meta = {"com.example/tag": "x"}
    given = [
        ResourceTemplate(
            uri_template=raw["uriTemplate"],
            name=raw["name"],
            title=raw.get("title"),
            description=raw.get("description"),
            icons=raw.get("icons"),
            annotations=raw.get("annotations"),
            mime_type=raw.get("mimeType"),
            meta=mutable_meta if idx == 0 else raw.get("_meta"),
        )
        for idx, raw in enumerate(allowed_raw)
    ]
    provider = _TemplateProvider(given)
    server = create_server("tmpl-server", resources=provider, tools_list_ttl_ms=12_345)

    # Templates are fixed when the server is built: mutating the list or nested metadata has no effect.
    given.pop()
    mutable_meta["ui"] = {}
    provider.templates = []

    # Modern HTTP
    async with http_client(server, stateless=True) as http:
        _, listed = await post_modern(http, "resources/templates/list")
        assert listed["result"]["resourceTemplates"] == allowed_raw
        assert listed["result"]["ttlMs"] == 12_345
        assert listed["result"]["cacheScope"] == "public"

        _, resources = await post_modern(http, "resources/list")
        assert resources["result"]["resources"] == []

        _, hit = await post_modern(http, "resources/read", {"uri": "notes://image/7"})
        assert hit["result"]["contents"] == [
            {"uri": "notes://image/7", "blob": base64.b64encode(binary).decode("ascii")}
        ]

        _, miss = await post_modern(
            http, "resources/read", {"uri": "notes://image/8"}, expected_status=None
        )
        assert miss["error"]["code"] == -32602

        _, bad_cursor = await post_modern(
            http, "resources/templates/list", {"cursor": "x"}, expected_status=None
        )
        assert bad_cursor["error"]["code"] == -32602

    # Legacy HTTP
    async with http_client(server, stateless=False) as http:
        session_id, _ = await legacy_session(http)
        listed = await post_legacy(http, session_id, "resources/templates/list")
        assert listed["result"]["resourceTemplates"] == allowed_raw
        assert "ttlMs" not in listed["result"]

        hit = await post_legacy(http, session_id, "resources/read", {"uri": "notes://image/7"})
        assert hit["result"]["contents"] == [
            {"uri": "notes://image/7", "blob": base64.b64encode(binary).decode("ascii")}
        ]

        bad_cursor = await post_legacy(
            http, session_id, "resources/templates/list", {"cursor": "x"}
        )
        assert bad_cursor["error"]["code"] == -32602

    # Modern and legacy stdio streams
    async with stream_session(server) as (send, _notify):
        listed = await send("resources/templates/list", {"_meta": modern_meta()}, req_id=1)
        assert listed["result"]["resourceTemplates"] == allowed_raw
        assert listed["result"]["ttlMs"] == 12_345
        assert listed["result"]["cacheScope"] == "public"

    async with stream_session(server) as (send, notify):
        await send(
            "initialize",
            {
                "protocolVersion": LEGACY,
                "capabilities": {},
                "clientInfo": {"name": "stdio-legacy", "version": "0"},
            },
            req_id=1,
        )
        await notify("notifications/initialized")
        listed = await send("resources/templates/list", req_id=2)
        assert listed["result"]["resourceTemplates"] == allowed_raw
