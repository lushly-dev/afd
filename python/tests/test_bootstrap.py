"""Tests for bootstrap commands."""

import pytest

from afd import CONTRACT_VERSION, success
from afd.core.commands import (
    CommandDefinition,
    CommandExample,
    CommandParameter,
    create_command_registry,
)
from afd.core.wire import to_wire
from afd.server.bootstrap import (
    create_afd_docs_command,
    create_afd_help_command,
    create_afd_schema_command,
    get_bootstrap_commands,
)
from afd.server.bootstrap.afd_docs import AfdDocsInput
from afd.server.bootstrap.afd_help import AfdHelpInput
from afd.server.bootstrap.afd_schema import (
    AfdSchemaInput,
    _command_type_name,
    _render_named_typescript_type,
    _schema_to_typescript,
)
from afd.server.decorators import command_to_definition, define_command


# Test helper to create sample commands
async def sample_handler(input, context=None):
    return success({"result": "ok"})


def create_sample_commands():
    """Create sample commands for testing."""
    return [
        CommandDefinition(
            name="todo-create",
            description="Create a new todo item",
            handler=sample_handler,
            category="todo",
            tags=["todo", "mutation", "write"],
            mutation=True,
            version="1.0.0",
            returns={"type": "object", "properties": {"id": {"type": "string"}}},
            examples=[CommandExample(input={"title": "Buy milk"}, title="Basic")],
            requires=["workspace-open"],
            contexts=["editing"],
            parameters=[
                CommandParameter(
                    name="title",
                    type="string",
                    description="Todo title",
                    required=True,
                ),
                CommandParameter(
                    name="priority",
                    type="number",
                    description="Priority level",
                    required=False,
                    default=1,
                ),
            ],
        ),
        CommandDefinition(
            name="todo-list",
            description="List all todo items",
            handler=sample_handler,
            category="todo",
            tags=["todo", "read", "safe"],
            mutation=False,
            version="1.0.0",
        ),
        CommandDefinition(
            name="user-get",
            description="Get user by ID",
            handler=sample_handler,
            category="user",
            tags=["user", "read", "safe"],
            mutation=False,
            version="1.0.0",
            parameters=[
                CommandParameter(
                    name="id",
                    type="string",
                    description="User ID",
                    required=True,
                ),
            ],
        ),
    ]


# ============================================================================
# afd-help command tests
# ============================================================================


class TestAfdHelp:
    """Tests for afd-help bootstrap command."""

    def test_create_afd_help_command(self):
        """Test creating the afd-help command."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        assert cmd.name == "afd-help"
        assert cmd.category == "bootstrap"
        assert "bootstrap" in cmd.tags
        assert cmd.mutation is False

    @pytest.mark.asyncio
    async def test_list_all_commands(self):
        """Test listing all commands without filter."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({}, None)

        assert result.success is True
        assert result.data.total == 3
        assert result.data.filtered is False
        assert len(result.data.commands) == 3

    @pytest.mark.asyncio
    async def test_reports_contract_version(self):
        """afd-help reports the AFD contract version as contractVersion."""
        cmd = create_afd_help_command(create_sample_commands)

        result = await cmd.handler({"filter": "nothing-matches"}, None)

        assert result.data.total == 0
        assert result.data.contract_version == CONTRACT_VERSION
        assert to_wire(result)["data"]["contractVersion"] == CONTRACT_VERSION

    @pytest.mark.asyncio
    async def test_filter_by_tag(self):
        """Test filtering commands by tag."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({"filter": "todo"}, None)

        assert result.success is True
        assert result.data.total == 2
        assert result.data.filtered is True
        assert all("todo" in c.name for c in result.data.commands)

    @pytest.mark.asyncio
    async def test_filter_by_category(self):
        """Test filtering commands by category."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({"filter": "user"}, None)

        assert result.success is True
        assert result.data.total == 1
        assert result.data.commands[0].name == "user-get"

    @pytest.mark.asyncio
    async def test_filter_by_name(self):
        """Test filtering commands by name."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({"filter": "create"}, None)

        assert result.success is True
        assert result.data.total == 1
        assert result.data.commands[0].name == "todo-create"

    @pytest.mark.asyncio
    async def test_brief_format(self):
        """Test brief output format."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({"format": "brief"}, None)

        assert result.success is True
        # Brief format should not include category, tags, mutation
        for c in result.data.commands:
            assert c.category is None
            assert c.tags is None
            assert c.mutation is None

    @pytest.mark.asyncio
    async def test_full_format(self):
        """Test full output format."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({"format": "full"}, None)

        assert result.success is True
        # Full format should include category, tags, mutation
        todo_create = next(c for c in result.data.commands if c.name == "todo-create")
        assert todo_create.category == "todo"
        assert "mutation" in todo_create.tags
        assert todo_create.mutation is True
        assert todo_create.requires == ["workspace-open"]
        assert todo_create.contexts == ["editing"]
        assert todo_create.output_schema["properties"]["id"]["type"] == "string"

    @pytest.mark.asyncio
    async def test_full_format_omits_empty_tags_and_examples(self):
        """Empty tags and examples are left out, as afd-detail leaves them (#1480)."""
        commands = [
            CommandDefinition(name="no-lists", description="Declares none", handler=sample_handler),
            CommandDefinition(
                name="empty-lists",
                description="Declares empty lists",
                handler=sample_handler,
                tags=[],
                examples=[],
            ),
            *create_sample_commands(),
        ]
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({"format": "full"}, None)

        wire = to_wire(result.data)
        by_name = {entry["name"]: entry for entry in wire["commands"]}
        for name in ("no-lists", "empty-lists"):
            assert "tags" not in by_name[name]
            assert "examples" not in by_name[name]
        assert by_name["todo-create"]["tags"] == ["todo", "mutation", "write"]
        assert by_name["todo-create"]["examples"] == [
            {"title": "Basic", "input": {"title": "Buy milk"}}
        ]

    @pytest.mark.asyncio
    async def test_grouped_by_category(self):
        """Test commands are grouped by category."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler({}, None)

        assert result.success is True
        assert "todo" in result.data.grouped_by_category
        assert "user" in result.data.grouped_by_category
        assert len(result.data.grouped_by_category["todo"]) == 2
        assert len(result.data.grouped_by_category["user"]) == 1

    @pytest.mark.asyncio
    async def test_pydantic_input(self):
        """Test with Pydantic model input."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        result = await cmd.handler(AfdHelpInput(filter="todo", format="full"), None)

        assert result.success is True
        assert result.data.filtered is True

    @pytest.mark.asyncio
    @pytest.mark.parametrize("bad_format", ["FULL", "yaml", ""])
    async def test_unknown_format_returns_validation_error(self, bad_format):
        """afd-help rejects formats outside brief and full with VALIDATION_ERROR (#6076)."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        assert cmd.input_schema["properties"]["format"]["enum"] == ["brief", "full"]

        result = await cmd.handler({"format": bad_format}, None)

        assert result.success is False
        assert result.error is not None
        assert result.error.code == "VALIDATION_ERROR"
        assert result.error.suggestion
        assert result.error.details["errors"][0]["path"] == "format"

    @pytest.mark.asyncio
    async def test_empty_filter_lists_all_as_unfiltered(self):
        """Empty filter matches TypeScript !!input.filter and reports filtered=False (#6076)."""
        commands = create_sample_commands()
        cmd = create_afd_help_command(lambda: commands)

        empty = await cmd.handler({"filter": ""}, None)
        assert empty.success is True
        assert empty.data.filtered is False
        assert empty.data.total == 3
        assert empty.reasoning == "Listing 3 available commands"

        unfiltered = await cmd.handler({"filter": None}, None)
        assert unfiltered.success is True
        assert unfiltered.data.filtered is False

        matched = await cmd.handler({"filter": "todo"}, None)
        assert matched.success is True
        assert matched.data.filtered is True
        assert matched.data.total == 2


# ============================================================================
# afd-docs command tests
# ============================================================================


class TestAfdDocs:
    """Tests for afd-docs bootstrap command."""

    def test_create_afd_docs_command(self):
        """Test creating the afd-docs command."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        assert cmd.name == "afd-docs"
        assert cmd.category == "bootstrap"
        assert "bootstrap" in cmd.tags
        assert cmd.mutation is False

    @pytest.mark.asyncio
    async def test_generate_all_docs(self):
        """Test generating docs for all commands."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler({}, None)

        assert result.success is True
        assert result.data.command_count == 3
        assert "# Command Documentation" in result.data.markdown
        assert "## todo" in result.data.markdown
        assert "## user" in result.data.markdown

    @pytest.mark.asyncio
    async def test_generate_single_command_docs(self):
        """Test generating docs for a single command."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler({"command": "todo-create"}, None)

        assert result.success is True
        assert result.data.command_count == 1
        assert "todo-create" in result.data.markdown
        assert "todo-list" not in result.data.markdown

    @pytest.mark.asyncio
    async def test_command_not_found(self):
        """Test handling non-existent command."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler({"command": "nonexistent"}, None)

        assert result.success is True
        assert result.data.command_count == 0
        assert result.data.markdown == ""

    @pytest.mark.asyncio
    async def test_docs_include_tags(self):
        """Test that docs include tags."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler({"command": "todo-create"}, None)

        assert result.success is True
        assert "**Tags:**" in result.data.markdown
        assert "`mutation`" in result.data.markdown

    @pytest.mark.asyncio
    async def test_docs_include_parameters(self):
        """Test that docs include parameters."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler({"command": "todo-create"}, None)

        assert result.success is True
        assert "**Parameters:**" in result.data.markdown
        assert "| title |" in result.data.markdown
        assert "| priority |" in result.data.markdown

    # The same cases as the other ports: packages/server/src/bootstrap/afd-docs-table.test.ts.
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("name", "description", "row"),
        [
            ("order", "Sort order", "| order | string | Yes | Sort order |"),
            (
                "order",
                "Sort order: asc | desc",
                r"| order | string | Yes | Sort order: asc \| desc |",
            ),
            (
                "order",
                r"Split on \| or \\| or \d",
                r"| order | string | Yes | Split on \\\| or \\\\\| or \d |",
            ),
            (
                "order",
                "One\nTwo\r\nThree\rFour",
                "| order | string | Yes | One Two Three Four |",
            ),
            ("a|b", "Either", r"| a\|b | string | Yes | Either |"),
        ],
    )
    async def test_docs_keep_each_parameter_in_one_table_row(self, name, description, row):
        command = CommandDefinition(
            name="todo-list",
            description="List todos",
            handler=sample_handler,
            parameters=[
                CommandParameter(name=name, type="string", description=description, required=True)
            ],
        )
        cmd = create_afd_docs_command(lambda: [command])

        result = await cmd.handler({}, None)

        _, rows = result.data.markdown.split("|------|------|----------|-------------|\n")
        assert rows == f"{row}\n\n---\n"

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("types", "row"),
        [
            (["number", "null"], r"| count | number \| null | Yes | Maximum items |"),
            (["null", "number"], r"| count | null \| number | Yes | Maximum items |"),
        ],
    )
    async def test_docs_write_multi_type_parameters_in_schema_order(self, types, row):
        @define_command(
            name="todo-list",
            description="List todos",
            input_schema={
                "type": "object",
                "properties": {"count": {"type": types, "description": "Maximum items"}},
                "required": ["count"],
            },
        )
        async def todo_list(input, context=None):
            return success({})

        command = command_to_definition(todo_list)
        assert command is not None
        cmd = create_afd_docs_command(lambda: [command])

        result = await cmd.handler({}, None)

        _, rows = result.data.markdown.split("|------|------|----------|-------------|\n")
        assert rows.splitlines()[:2] == [row, ""]

    @pytest.mark.asyncio
    async def test_docs_include_mutation_info(self):
        """Test that docs include mutation information."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler({"command": "todo-create"}, None)

        assert result.success is True
        assert "**Mutation:** Yes" in result.data.markdown

    @pytest.mark.asyncio
    async def test_docs_include_requires_contexts_examples_and_output_schema(self):
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler({"command": "todo-create"}, None)

        assert result.success is True
        assert "**Requires:** `workspace-open`" in result.data.markdown
        assert "**Contexts:** `editing`" in result.data.markdown
        assert "**Examples:**" in result.data.markdown
        assert "**Output Schema:**" in result.data.markdown

    @pytest.mark.asyncio
    async def test_pydantic_input(self):
        """Test with Pydantic model input."""
        commands = create_sample_commands()
        cmd = create_afd_docs_command(lambda: commands)

        result = await cmd.handler(AfdDocsInput(command="todo-list"), None)

        assert result.success is True
        assert result.data.command_count == 1


# ============================================================================
# afd-schema command tests
# ============================================================================


class TestAfdSchema:
    """Tests for afd-schema bootstrap command."""

    def test_create_afd_schema_command(self):
        """Test creating the afd-schema command."""
        commands = create_sample_commands()
        cmd = create_afd_schema_command(lambda: commands)

        assert cmd.name == "afd-schema"
        assert cmd.category == "bootstrap"
        assert "bootstrap" in cmd.tags
        assert cmd.mutation is False

    @pytest.mark.asyncio
    async def test_export_all_schemas(self):
        """Test exporting schemas for all commands."""
        commands = create_sample_commands()
        cmd = create_afd_schema_command(lambda: commands)

        result = await cmd.handler({}, None)

        assert result.success is True
        assert result.data.count == 3
        assert result.data.format == "json"
        assert len(result.data.schemas) == 3

    @pytest.mark.asyncio
    async def test_schema_contains_properties(self):
        """Test that schemas contain properties from parameters."""
        commands = create_sample_commands()
        cmd = create_afd_schema_command(lambda: commands)

        result = await cmd.handler({}, None)

        assert result.success is True
        todo_create = next(s for s in result.data.schemas if s.name == "todo-create")

        assert "properties" in todo_create.input_schema
        assert "title" in todo_create.input_schema["properties"]
        assert "priority" in todo_create.input_schema["properties"]

    @pytest.mark.asyncio
    async def test_schema_contains_required(self):
        """Test that schemas contain required fields."""
        commands = create_sample_commands()
        cmd = create_afd_schema_command(lambda: commands)

        result = await cmd.handler({}, None)

        assert result.success is True
        todo_create = next(s for s in result.data.schemas if s.name == "todo-create")

        assert "required" in todo_create.input_schema
        assert "title" in todo_create.input_schema["required"]
        assert "priority" not in todo_create.input_schema["required"]

    @pytest.mark.asyncio
    async def test_typescript_format(self):
        """Test TypeScript format output."""
        commands = create_sample_commands()
        cmd = create_afd_schema_command(lambda: commands)

        result = await cmd.handler({"format": "typescript"}, None)

        assert result.success is True
        assert result.data.format == "typescript"
        assert result.data.count == 3
        todo_create = next(s for s in result.data.schemas if s.name == "todo-create")
        assert "export interface TodoCreateInput" in todo_create.typescript
        assert "export interface TodoCreateOutput" in todo_create.typescript

    @pytest.mark.asyncio
    async def test_schema_includes_output_schema(self):
        commands = create_sample_commands()
        cmd = create_afd_schema_command(lambda: commands)

        result = await cmd.handler({}, None)

        assert result.success is True
        todo_create = next(s for s in result.data.schemas if s.name == "todo-create")
        assert todo_create.output_schema["properties"]["id"]["type"] == "string"

    @pytest.mark.asyncio
    async def test_custom_json_schema_function(self):
        """Test using custom get_json_schema function."""
        commands = create_sample_commands()

        def custom_schema(cmd):
            return {"type": "object", "custom": True, "command": cmd.name}

        cmd = create_afd_schema_command(lambda: commands, custom_schema)

        result = await cmd.handler({}, None)

        assert result.success is True
        for schema in result.data.schemas:
            assert schema.input_schema.get("custom") is True

    @pytest.mark.asyncio
    async def test_pydantic_input(self):
        """Test with Pydantic model input."""
        commands = create_sample_commands()
        cmd = create_afd_schema_command(lambda: commands)

        result = await cmd.handler(AfdSchemaInput(format="json"), None)

        assert result.success is True
        assert result.data.format == "json"

    # The same cases as TypeScript where the shapes agree:
    # packages/server/src/bootstrap/json-schema-to-ts.test.ts (#6076, #6073).
    def test_ts_primitives_literals_unions_and_intersections(self):
        assert _schema_to_typescript({"type": "string"}) == "string"
        assert _schema_to_typescript({"type": "number"}) == "number"
        assert _schema_to_typescript({"type": "integer"}) == "number"
        assert _schema_to_typescript({"type": "boolean"}) == "boolean"
        assert _schema_to_typescript({"type": "null"}) == "null"
        assert _schema_to_typescript({"type": ["string", "null"]}) == "string | null"
        assert (
            _schema_to_typescript({"type": ["array", "null"], "items": {"type": "string"}})
            == "Array<string> | null"
        )

        # JSON literals rather than Python repr() (#6076).
        assert _schema_to_typescript({"const": True}) == "true"
        assert _schema_to_typescript({"const": False}) == "false"
        assert _schema_to_typescript({"const": None}) == "null"
        assert _schema_to_typescript({"const": 3}) == "3"
        assert _schema_to_typescript({"type": "string", "enum": ["a", "b"]}) == '"a" | "b"'
        assert _schema_to_typescript({"enum": [True, False]}) == "true | false"
        assert _schema_to_typescript({"enum": [None, "a"]}) == 'null | "a"'
        assert _schema_to_typescript({"enum": [1, True]}) == "1 | true"

        # Unions, intersections and parenthesizing (#6076).
        assert (
            _schema_to_typescript({"anyOf": [{"type": "string"}, {"type": "number"}]})
            == "string | number"
        )
        assert _schema_to_typescript({"oneOf": [{"const": "x"}, {"const": "x"}]}) == '"x"'
        assert (
            _schema_to_typescript(
                {
                    "allOf": [
                        {"anyOf": [{"type": "string"}, {"type": "null"}]},
                        {"type": "string"},
                    ]
                }
            )
            == "(string | null) & string"
        )
        assert (
            _schema_to_typescript(
                {
                    "allOf": [
                        {
                            "type": "object",
                            "properties": {"a": {"type": "string"}},
                            "required": ["a"],
                        },
                        {
                            "type": "object",
                            "properties": {"b": {"anyOf": [{"type": "string"}, {"type": "null"}]}},
                        },
                    ]
                }
            )
            == "{\n\ta: string;\n} & {\n\tb?: string | null;\n}"
        )
        assert (
            _schema_to_typescript(
                {"type": "array", "items": {"anyOf": [{"type": "string"}, {"type": "number"}]}}
            )
            == "Array<string | number>"
        )
        assert (
            _schema_to_typescript(
                {
                    "anyOf": [
                        {"type": "array", "items": {"type": "string"}},
                        {"enum": ["a", "b"]},
                    ]
                }
            )
            == 'Array<string> | ("a" | "b")'
        )
        assert (
            _schema_to_typescript({"anyOf": [{"const": 'a|"b&'}, {"type": "number"}]})
            == '"a|\\"b&" | number'
        )

    def test_ts_arrays_objects_quoted_keys_and_extra_keys(self):
        assert _schema_to_typescript({"type": "array"}) == "unknown[]"
        assert _schema_to_typescript({"type": "array", "items": False}) == "Array<never>"
        assert (
            _schema_to_typescript(
                {
                    "type": "object",
                    "properties": {
                        "first-name": {
                            "type": "string",
                            "description": "Given */ name\nline two",
                        },
                        "tags": {"type": "array", "items": {"type": "string"}},
                    },
                    "required": ["first-name"],
                    "additionalProperties": {"type": "number"},
                }
            )
            == '{\n\t/** Given *\\/ name line two */\n\t"first-name": string;\n\ttags?: Array<string>;\n\t/** Extra keys have type number; the index signature also covers the named fields. */\n\t[key: string]: number | string | Array<string> | undefined;\n}'
        )
        assert (
            _schema_to_typescript({"type": "object", "additionalProperties": True})
            == "{\n\t[key: string]: unknown;\n}"
        )
        assert (
            _schema_to_typescript({"type": "object", "properties": {}}) == "Record<string, never>"
        )
        assert (
            _schema_to_typescript({"properties": {"a": {"type": "string"}}})
            == "{\n\ta?: string;\n}"
        )

        # #6073 rule: widen typed additionalProperties only when needed.
        assert (
            _schema_to_typescript(
                {
                    "type": "object",
                    "properties": {"name": {"type": "string"}},
                    "required": ["name"],
                    "additionalProperties": {"type": "number"},
                }
            )
            == "{\n\tname: string;\n\t/** Extra keys have type number; the index signature also covers the named fields. */\n\t[key: string]: number | string;\n}"
        )
        assert (
            _schema_to_typescript(
                {
                    "type": "object",
                    "properties": {"count": {"type": "number"}},
                    "additionalProperties": {"type": "number"},
                }
            )
            == "{\n\tcount?: number;\n\t/** Extra keys have type number; the index signature also covers the named fields. */\n\t[key: string]: number | undefined;\n}"
        )
        assert (
            _schema_to_typescript(
                {
                    "type": "object",
                    "properties": {"count": {"type": "number"}},
                    "required": ["count"],
                    "additionalProperties": {"type": "number"},
                }
            )
            == "{\n\tcount: number;\n\t[key: string]: number;\n}"
        )
        assert (
            _schema_to_typescript(
                {
                    "type": "object",
                    "properties": {"name": {"type": "string"}},
                    "required": ["name"],
                    "additionalProperties": {},
                }
            )
            == "{\n\tname: string;\n\t[key: string]: unknown;\n}"
        )
        assert (
            _schema_to_typescript(
                {
                    "type": "object",
                    "additionalProperties": {"type": "number"},
                }
            )
            == "{\n\t[key: string]: number;\n}"
        )
        assert (
            _schema_to_typescript(
                {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "nested": {
                            "type": "object",
                            "properties": {"label": {"type": "string"}},
                            "required": ["label"],
                            "additionalProperties": {"type": "number"},
                        },
                    },
                    "required": ["name", "nested"],
                    "additionalProperties": {
                        "type": "object",
                        "properties": {
                            "score": {"type": "number", "description": "Score */ value"},
                        },
                        "required": ["score"],
                    },
                }
            )
            == "{\n\tname: string;\n\tnested: {\n\t\tlabel: string;\n\t\t/** Extra keys have type number; the index signature also covers the named fields. */\n\t\t[key: string]: number | string;\n\t};\n\t/** Extra keys have type { /** Score *\\/ value *\\/ score: number; }; the index signature also covers the named fields. */\n\t[key: string]: {\n\t\t/** Score *\\/ value */\n\t\tscore: number;\n\t} | string | {\n\t\tlabel: string;\n\t\t/** Extra keys have type number; the index signature also covers the named fields. */\n\t\t[key: string]: number | string;\n\t};\n}"
        )

    def test_ts_fallbacks_depth_limit_and_type_names(self):
        assert _schema_to_typescript({"$ref": "#/definitions/Node"}) == "unknown"
        assert _schema_to_typescript({}) == "unknown"
        assert _schema_to_typescript(True) == "unknown"
        assert _schema_to_typescript(False) == "never"
        assert _schema_to_typescript("string") == "unknown"  # type: ignore[arg-type]

        deep: dict[str, object] = {"type": "string"}
        for _ in range(40):
            deep = {"type": "array", "items": deep}
        assert "unknown" in _schema_to_typescript(deep)

        assert _command_type_name("todo-create") == "TodoCreate"
        assert _command_type_name("todo_create") == "TodoCreate"
        assert _command_type_name("3d-render") == "_3dRender"
        assert _command_type_name("--") == "Command"

        enum_object = {"type": "object", "enum": [{"a": 1}, {"b": 2}]}
        assert (
            _render_named_typescript_type("ChoiceInput", enum_object)
            == 'export type ChoiceInput = {"a":1} | {"b":2};'
        )

    @pytest.mark.asyncio
    async def test_afd_schema_typescript_end_to_end_edge_cases(self):
        """End-to-end afd-schema format=typescript covers #6076 cases."""
        schema = {
            "type": "object",
            "properties": {
                "done": {"type": "boolean"},
                "due": {"type": "string"},
                "due-date": {"type": "string"},
                "flag": {"const": True},
                "empty": {"const": None},
                "toggle": {"enum": [True, False]},
                "nullable": {"enum": [None, "a"]},
                "narrowed": {
                    "allOf": [
                        {"anyOf": [{"type": "string"}, {"type": "null"}]},
                        {"type": "string"},
                    ]
                },
            },
            "required": [
                "done",
                "due",
                "due-date",
                "flag",
                "empty",
                "toggle",
                "nullable",
                "narrowed",
            ],
            "additionalProperties": {"type": "number"},
        }
        command = CommandDefinition(
            name="task-update",
            description="Update task",
            handler=sample_handler,
            input_schema=schema,
        )
        cmd = create_afd_schema_command(lambda: [command])
        result = await cmd.handler({"format": "typescript"}, None)

        assert result.success is True
        ts = result.data.schemas[0].typescript
        assert ts == (
            "export interface TaskUpdateInput {\n"
            "\tdone: boolean;\n"
            "\tdue: string;\n"
            '\t"due-date": string;\n'
            "\tflag: true;\n"
            "\tempty: null;\n"
            "\ttoggle: true | false;\n"
            '\tnullable: null | "a";\n'
            "\tnarrowed: (string | null) & string;\n"
            "\t/** Extra keys have type number; the index signature also covers the named fields. */\n"
            "\t[key: string]: number | boolean | string | true | null | (true | false)"
            ' | (null | "a") | ((string | null) & string);\n'
            "}\n"
            "export type TaskUpdateOutput = unknown;"
        )

    @pytest.mark.asyncio
    async def test_afd_schema_typescript_parameter_object_stays_open(self):
        """Parameter-only object fields stay open instead of emitting Record<string, never>."""
        command = CommandDefinition(
            name="todo-create",
            description="Create",
            handler=sample_handler,
            parameters=[
                CommandParameter(
                    name="meta",
                    type="object",
                    description="Extra metadata",
                    required=True,
                ),
            ],
        )
        cmd = create_afd_schema_command(lambda: [command])
        result = await cmd.handler({"format": "typescript"}, None)

        assert result.success is True
        assert result.data.schemas[0].typescript == (
            "export interface TodoCreateInput {\n"
            "\t/** Extra metadata */\n"
            "\tmeta: {\n"
            "\t\t[key: string]: unknown;\n"
            "\t};\n"
            "}\n"
            "export type TodoCreateOutput = unknown;"
        )

    @pytest.mark.asyncio
    async def test_afd_schema_typescript_disambiguates_colliding_type_names(self):
        """Commands with colliding normalized names get numeric suffixes, as in TypeScript."""
        commands = [
            CommandDefinition(
                name="todo-create",
                description="Create",
                handler=sample_handler,
                input_schema={"type": "object"},
            ),
            CommandDefinition(
                name="todo_create",
                description="Create too",
                handler=sample_handler,
                input_schema={"type": "object"},
            ),
        ]
        cmd = create_afd_schema_command(lambda: commands)
        result = await cmd.handler({"format": "typescript"}, None)

        assert result.success is True
        first, second = result.data.schemas
        assert first.typescript == (
            "export type TodoCreateInput = Record<string, never>;\n"
            "export type TodoCreateOutput = unknown;"
        )
        assert second.typescript == (
            "export type TodoCreateInput2 = Record<string, never>;\n"
            "export type TodoCreateOutput2 = unknown;"
        )


# ============================================================================
# get_bootstrap_commands tests
# ============================================================================


class TestGetBootstrapCommands:
    """Tests for get_bootstrap_commands function."""

    def test_returns_three_commands(self):
        """Test that all three bootstrap commands are returned."""
        commands = create_sample_commands()
        bootstrap = get_bootstrap_commands(lambda: commands)

        assert len(bootstrap) == 3
        names = [cmd.name for cmd in bootstrap]
        assert "afd-help" in names
        assert "afd-docs" in names
        assert "afd-schema" in names

    def test_all_commands_are_bootstrap_category(self):
        """Test that all commands have bootstrap category."""
        commands = create_sample_commands()
        bootstrap = get_bootstrap_commands(lambda: commands)

        for cmd in bootstrap:
            assert cmd.category == "bootstrap"
            assert "bootstrap" in cmd.tags

    def test_all_commands_are_readonly(self):
        """Test that all commands are read-only."""
        commands = create_sample_commands()
        bootstrap = get_bootstrap_commands(lambda: commands)

        for cmd in bootstrap:
            assert cmd.mutation is False

    def test_with_options(self):
        """Test passing options to get_bootstrap_commands."""
        commands = create_sample_commands()

        def custom_schema(cmd):
            return {"custom": True}

        bootstrap = get_bootstrap_commands(
            lambda: commands,
            options={"get_json_schema": custom_schema},
        )

        assert len(bootstrap) == 3

    @pytest.mark.asyncio
    async def test_bootstrap_commands_work_with_registry(self):
        """Test that bootstrap commands work with a command registry."""
        registry = create_command_registry()

        # Register sample commands
        for cmd in create_sample_commands():
            registry.register(cmd)

        # Get bootstrap commands that reference the registry
        bootstrap = get_bootstrap_commands(registry.list)

        # Register bootstrap commands
        for cmd in bootstrap:
            registry.register(cmd)

        # Execute afd-help
        result = await registry.execute("afd-help", {})
        assert result.success is True
        # Should include both sample commands and bootstrap commands
        assert result.data.total == 6  # 3 sample + 3 bootstrap

    @pytest.mark.asyncio
    async def test_bootstrap_help_shows_bootstrap_commands(self):
        """Test that afd-help can list bootstrap commands too."""
        commands = create_sample_commands()

        # Create a mutable list that includes bootstrap commands
        all_commands = list(commands)
        bootstrap = get_bootstrap_commands(lambda: all_commands)
        all_commands.extend(bootstrap)

        # Now execute help
        help_cmd = bootstrap[0]  # afd-help
        result = await help_cmd.handler({"filter": "bootstrap"}, None)

        assert result.success is True
        assert result.data.total == 3
        assert all(c.name.startswith("afd-") for c in result.data.commands)
