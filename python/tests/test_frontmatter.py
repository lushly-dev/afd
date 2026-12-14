"""Tests for the YAML 1.2 core frontmatter parser (``spec/mcp-resources.md``, S2)."""

from __future__ import annotations

import time
from typing import Any

import pytest

from afd.server.frontmatter import FrontmatterError, parse_frontmatter


def test_parses_yaml_12_core_scalars_and_nested_structures():
    doc = (
        "---\n"
        "name: hello-greeting\n"
        "description: Greet a person.\n"
        "updated: 2026-11-01\n"
        "yes_plain: yes\n"
        "no_plain: no\n"
        "on_plain: on\n"
        "off_plain: off\n"
        "bool_true: true\n"
        "bool_false: False\n"
        "null_tilde: ~\n"
        "null_word: null\n"
        "null_empty:\n"
        "int_dec: 42\n"
        "int_neg: -7\n"
        "int_leading_zero: 010\n"
        "int_oct: 0o10\n"
        "int_hex: 0x10\n"
        "float_val: 3.5\n"
        "float_exp: 1e3\n"
        'quoted_num: "42"\n'
        "quoted_bool: 'true'\n"
        "items:\n"
        "  - a\n"
        "  - 2\n"
        "  - { nested: true }\n"
        "---\n"
        "\n# Body\n"
    )
    parsed = parse_frontmatter(doc)
    assert parsed["name"] == "hello-greeting"
    assert parsed["updated"] == "2026-11-01"
    # YAML 1.2 core: yes/no/on/off are strings, not booleans.
    assert parsed["yes_plain"] == "yes"
    assert parsed["no_plain"] == "no"
    assert parsed["on_plain"] == "on"
    assert parsed["off_plain"] == "off"
    assert parsed["bool_true"] is True
    assert parsed["bool_false"] is False
    assert parsed["null_tilde"] is None
    assert parsed["null_word"] is None
    assert parsed["null_empty"] is None
    assert parsed["int_dec"] == 42
    assert parsed["int_neg"] == -7
    # YAML 1.2 core: 010 is decimal 10 (not YAML 1.1 octal 8); 0o10 is octal 8.
    assert parsed["int_leading_zero"] == 10
    assert parsed["int_oct"] == 8
    assert parsed["int_hex"] == 16
    assert parsed["float_val"] == 3.5
    assert parsed["float_exp"] == 1000.0
    assert parsed["quoted_num"] == "42"
    assert parsed["quoted_bool"] == "true"
    assert parsed["items"] == ["a", 2, {"nested": True}]


def test_accepts_crlf_and_eof_closing_delimiter():
    doc = "---\r\nname: hello\r\ndescription: Hi.\r\n---"
    assert parse_frontmatter(doc) == {"name": "hello", "description": "Hi."}


@pytest.mark.parametrize(
    ("label", "doc"),
    [
        ("missing opening delimiter", "# Just markdown\n"),
        ("missing closing delimiter", "---\nname: hello\n"),
        ("root sequence", "---\n- a\n- b\n---\n"),
        ("root scalar", "---\nhello\n---\n"),
        ("YAML anchor", "---\nname: &a hello\ndescription: hi\n---\n"),
        ("YAML alias", "---\nname: &a hello\ndescription: *a\n---\n"),
        ("explicit tag", "---\nname: !!str hello\ndescription: hi\n---\n"),
        ("custom tag", "---\nname: !custom hello\ndescription: hi\n---\n"),
        ("duplicate key", "---\nname: hello\nname: world\ndescription: hi\n---\n"),
        ("non-string key (int)", "---\n1: hello\ndescription: hi\n---\n"),
        ("non-string key (bool)", "---\ntrue: hello\ndescription: hi\n---\n"),
        ("non-finite .inf", "---\nname: hello\ndescription: hi\nlimit: .inf\n---\n"),
        ("non-finite -.inf", "---\nname: hello\ndescription: hi\nlimit: -.inf\n---\n"),
        ("non-finite .nan", "---\nname: hello\ndescription: hi\nlimit: .nan\n---\n"),
        ("merge key via alias", "---\nbase: &b\n  a: 1\n<<: *b\n---\n"),
    ],
)
def test_refuses_forbidden_yaml_constructs(label: str, doc: str):
    with pytest.raises(FrontmatterError):
        parse_frontmatter(doc)


def test_enforces_max_nesting_depth_64():
    # 64 levels of nesting (root mapping = depth 1, plus 63 nested mappings) succeeds.
    lines_ok = ["---"]
    for i in range(63):
        lines_ok.append(f"{'  ' * i}k{i}:")
    lines_ok.append(f"{'  ' * 63}leaf: ok")
    lines_ok.append("---")
    assert isinstance(parse_frontmatter("\n".join(lines_ok)), dict)

    # 65 levels of nesting is refused.
    lines_bad = ["---"]
    for i in range(64):
        lines_bad.append(f"{'  ' * i}k{i}:")
    lines_bad.append(f"{'  ' * 64}leaf: nope")
    lines_bad.append("---")
    with pytest.raises(FrontmatterError, match="64"):
        parse_frontmatter("\n".join(lines_bad))


def test_refuses_huge_non_finite_integers_and_non_lf_fences():
    huge_dec = "---\nname: hello\ndescription: hi\nbig: " + ("9" * 5000) + "\n---\n"
    huge_hex = "---\nname: hello\ndescription: hi\nbig: 0x" + ("f" * 5000) + "\n---\n"
    huge_oct = "---\nname: hello\ndescription: hi\nbig: 0o" + ("7" * 5000) + "\n---\n"
    for doc in (huge_dec, huge_hex, huge_oct):
        with pytest.raises(FrontmatterError, match="finite"):
            parse_frontmatter(doc)

    # U+2028 inside a quoted string must not prematurely close the frontmatter fence.
    doc_u2028 = '---\nname: hello\ndescription: "a\u2028---"\n---\n'
    parsed = parse_frontmatter(doc_u2028)
    assert parsed["description"] == "a\u2028---"

    # Bare CR line endings are not valid --- fences.
    with pytest.raises(FrontmatterError):
        parse_frontmatter("---\rname: hello\rdescription: hi\r---")


# YAML 1.2 lets a tab separate tokens and sit inside a plain scalar, but never indent (YAML 1.2.2,
# sections 6.1 to 6.3). The answers are the ones Rust's saphyr-parser and TypeScript's yaml agree on.
@pytest.mark.parametrize(
    ("yaml_text", "expected"),
    [
        ("a:\tb", {"a": "b"}),
        ("{a:\tb}", {"a": "b"}),
        ("{?\tkey: value}", {"key": "value"}),
        ("{? key: value}", {"key": "value"}),
        ("a: [x -]", {"a": ["x -"]}),
        ("a:\t\tb\nc:\td", {"a": "b", "c": "d"}),
        ("a: b\t# c", {"a": "b"}),
        ("a: x\ty", {"a": "x\ty"}),
        ("a: [x,\ty]", {"a": ["x", "y"]}),
        ("a:\t|\n  text", {"a": "text\n"}),
        ("a\t: b", {"a": "b"}),
        ("a:\n  \tb", {"a": "b"}),
        ("a:\n- \tx", {"a": ["x"]}),
        ("a:\n  -\tx", {"a": ["x"]}),
        ('a: "x"\t# c', {"a": "x"}),
        ("? a\n:\tb", {"a": "b"}),
        ("a: b\n\t\nc: d", {"a": "b", "c": "d"}),
        ("a: x\n  \ty", {"a": "x y"}),
        ("a: x\t\n  y", {"a": "x y"}),
        ("a: >-\t# note\n  text", {"a": "text"}),
        ("a:\n  \t|2\n  \t", {"a": "\t\n"}),
        ("a: [\n \ty]", {"a": ["y"]}),
        ("a: [x,\n\t]", {"a": ["x"]}),
        ("a: {k: v,\n\t}", {"a": {"k": "v"}}),
        ("a:\n  b: [x,\n  \t]", {"a": {"b": ["x"]}}),
    ],
)
def test_accepts_a_tab_that_separates(yaml_text: str, expected: dict):
    assert parse_frontmatter(f"---\n{yaml_text}\n---\n") == expected


@pytest.mark.parametrize(
    "yaml_text",
    [
        "a:\n\tb: c",
        "a:\n\t- x",
        "a:\n\tb",
        "a: x\n\ty",
        "a:\n  b: c\n\td: e",
        "a:\n  b: c\n  \td: e",
        "a:\n  b:\n\t\tc",
        # In a block scalar, even on an empty line (YAML test suite Y79Y).
        "a: |\n\t",
        "foo: |\n\t\nbar: 1",
        "a:\n  b: |\n\t\n  c: d",
        # In a flow collection's lines, which are indented past their block too.
        "a: [\n\ty]",
        "a: [x\n\t, y]",
        "a:\n  b: [\n \tx]",
        "a:\n  b: [x\n \t]",
        # Its closing line may sit at the block's indentation, not under it.
        "a:\n  b: [x,\n\t]",
        "a:\n  b: {k: v,\n \t}",
        # A nested collection's closing line is indented past the block, as its entries are.
        "a: [{\n\t}]",
    ],
)
def test_refuses_a_tab_that_indents(yaml_text: str):
    with pytest.raises(FrontmatterError, match="not valid YAML"):
        parse_frontmatter(f"---\n{yaml_text}\n---\n")


@pytest.mark.parametrize("yaml_text", ["{? -}", "{?\t-}", "a: [-]"])
def test_refuses_a_dash_that_starts_nothing_in_flow_context(yaml_text: str):
    with pytest.raises(FrontmatterError):
        parse_frontmatter(f"---\n{yaml_text}\n---\n")


def test_names_the_line_of_a_repeated_key():
    with pytest.raises(FrontmatterError, match=r'repeats the key "a" \(line 3\)'):
        parse_frontmatter("---\na: 1\na: |\n  text\n---\n")
    with pytest.raises(FrontmatterError, match=r'repeats the key "b" \(line 4\)'):
        parse_frontmatter("---\nx:\n  b: 1\n  b: 2\n---\n")


# YAML 1.2 where PyYAML follows YAML 1.1 or is lenient (#3644). As above, the answers are the ones
# Rust's saphyr-parser and TypeScript's yaml agree on.
@pytest.mark.parametrize(
    ("yaml_text", "expected"),
    [
        # In flow context `?` and `:` are indicators only before whitespace.
        ("{?name: v}", {"?name": "v"}),
        ("{? ?name: v}", {"?name": "v"}),
        ("{? name: v}", {"name": "v"}),
        ("{a: :x, b: x?y}", {"a": ":x", "b": "x?y"}),
        ("a: [b\n ? more]", {"a": ["b ? more"]}),
        ("a: [-?, ::x]", {"a": ["-?", "::x"]}),
        # After a quoted key `:` needs nothing after it.
        ("{\"a\":b, 'c' :d}", {"a": "b", "c": "d"}),
        ("{a:b}", {"a:b": None}),
        # An implicit key may run over lines in a flow mapping.
        ("a: {'x\n  y': v}", {"a": {"x y": "v"}}),
        ("a: {x\n  y: v}", {"a": {"x y": "v"}}),
        ("a: {x\n : v}", {"a": {"x": "v"}}),
        # Comment and empty lines, and the line that closes a flow collection, need no indentation.
        ("a: [x,\n# c\n\n  y]", {"a": ["x", "y"]}),
        ("a: [\n  x\n]", {"a": ["x"]}),
        ("a:\n  b: {\n    c: d\n  }", {"a": {"b": {"c": "d"}}}),
        ("{\na: b\n}", {"a": "b"}),
        ("a: 'x\n\n y'", {"a": "x\ny"}),
        ("a:\n- |\n x", {"a": ["x\n"]}),
        ("a:\n |\n x", {"a": "x\n"}),
        ("a: [] # c", {"a": []}),
        ("a: x#y", {"a": "x#y"}),
        # An empty block scalar's spaces are no indentation for the next key to miss.
        ("a: |\n   \nb: 1", {"a": "", "b": 1}),
    ],
)
def test_reads_flow_context_as_yaml_12(yaml_text: str, expected: dict):
    assert parse_frontmatter(f"---\n{yaml_text}\n---\n") == expected


@pytest.mark.parametrize(
    "yaml_text",
    [
        # A flow collection's lines are indented past the block it is in.
        "a: {\nx: 2}",
        "a: [\ny]",
        "a:\n  b: [x,\n  y]",
        "a:\n  b: [x,\n ]",
        "a: [{\n}]",
        # Also in the middle of a plain scalar, where Rust accepts it and TypeScript does not.
        "a: [x\ny]",
        # So are a quoted scalar's, its closing quote's included.
        "a: 'x\ny'",
        "a:\n  h: 'i\n j'",
        'a: "x\n"',
        'a: "x\\\ny"',
        "a: ['x\n\t\n y']",
        # And a block scalar's header.
        "a:\n|\n  f: g",
        "a:\n-\n>",
        # A leading empty line with more spaces than the content.
        "a: |\n   \n x",
        # A comment needs whitespace before it.
        "a: []#x",
        "a: 'x'#y",
        "{#e: x}",
        # An implicit key is on one line outside a flow mapping.
        "a: ['x\n  y': v]",
        "a: [{}, ['x\n  y': v]]",
        "'x\n y': v",
    ],
)
def test_refuses_what_yaml_12_refuses(yaml_text: str):
    with pytest.raises(FrontmatterError, match="not valid YAML"):
        parse_frontmatter(f"---\n{yaml_text}\n---\n")


@pytest.mark.parametrize(
    "yaml_text",
    [
        "\ufeffa: b",
        "# c\n\ufeffa: b",
        "\n\ufeff# c\n\ufeffa: b",
        "\ufeff--- \na: b",
        "a: b\n...\n\ufeff# c",
        "a: b\n...\n\ufeff",
        "# c\r\n\ufeffa: b\r\n...\r\n\ufeff# d",
        # A bare carriage return ends a line, so the mark starts one rather than sitting in the
        # comment.
        "# c\r\ufeffa: b",
    ],
)
def test_drops_a_byte_order_mark_outside_the_document(yaml_text: str):
    # YAML 1.2 (section 5.2) allows one before a document or a comment outside it (#4046).
    assert parse_frontmatter(f"---\n{yaml_text}\n---\n") == {"a": "b"}


@pytest.mark.parametrize(
    ("yaml_text", "expected"),
    [
        ("a: 'x\ufeffy'", {"a": "x\ufeffy"}),
        ('a: "x\n  \ufeffy"', {"a": "x \ufeffy"}),
        ("a: 'x\n  \ufeffy'", {"a": "x \ufeffy"}),
        ('"x\ufeffy": b', {"x\ufeffy": "b"}),
        ('a: ["x\ufeffy"]', {"a": ["x\ufeffy"]}),
        ('a: "x\u2028\ufeffy"', {"a": "x\u2028\ufeffy"}),
        ('a: "\U0001f600\ufeffy"', {"a": "\U0001f600\ufeffy"}),
        ('--- {a: "x\ufeffy"}', {"a": "x\ufeffy"}),
    ],
)
def test_keeps_a_byte_order_mark_in_a_quoted_scalar(yaml_text: str, expected: dict[str, Any]):
    # Only a quoted scalar may hold one inside the document, as in YAML 1.2 (#4118).
    assert parse_frontmatter(f"---\n{yaml_text}\n---\n") == expected


@pytest.mark.parametrize(
    "yaml_text",
    [
        "a: b\n\ufeffc: d",
        "a: x\ufeffy",
        "a: |\n  \ufeffd",
        "x\ufeffy: b",
        "a: [x\ufeffy]",
        "a: b\ufeff",
        "a: b\n\ufeff# c",
        "a: b # x\ufeff",
        "a: b\n\ufeff",
        "key:\n  \ufeffb: c",
        "--- # x\ufeff\na: b",
        "\ufeff\ufeffname: x",
        "# c\ra: 1\n\ufeffa: 2",
        "# x\ufeff\na: b",
        "a: b\n...\n# x\ufeff",
        "%YAML 1.2 # x\ufeff\n--- \na: b",
    ],
)
def test_refuses_a_byte_order_mark_outside_a_quoted_scalar(yaml_text: str):
    # YAML 1.2 refuses one anywhere but a quoted scalar or a line's start outside the document,
    # as Rust and C++ do (#4118). PyYAML refuses some of them itself.
    with pytest.raises(FrontmatterError):
        parse_frontmatter(f"---\n{yaml_text}\n---\n")


@pytest.mark.parametrize(
    "yaml_text",
    [
        "--- \n﻿a: b",
        "--- \n# c\n﻿a: b",
        "--- \n\n﻿# c\na: b",
        "%YAML 1.2\n﻿--- \na: b",
        "%YAML 1.2\n﻿# c\n--- \na: b",
        "--- \r\n﻿a: b",
    ],
)
def test_refuses_a_byte_order_mark_inside_the_document_before_its_content(yaml_text: str):
    # YAML 1.2 forbids one there; Rust and C++ refuse it too (#4082).
    with pytest.raises(FrontmatterError, match="byte order mark is not allowed inside"):
        parse_frontmatter(f"---\n{yaml_text}\n---\n")


@pytest.mark.parametrize("ch", ["\x85", "\u2028", "\u2029"])
def test_reads_yaml_11_line_breaks_as_characters(ch: str):
    # YAML 1.2 breaks lines only at LF and CR. The private-use character checks that the one these
    # are hidden behind while parsing is not one the text holds.
    parsed = parse_frontmatter(
        f'---\na: "x{ch} y\ue000"\nb: p{ch}q # c{ch}d: 1\nc: [r{ch}s]\nt: |\n  u{ch}v\n---\n'
    )
    assert parsed == {"a": f"x{ch} y\ue000", "b": f"p{ch}q", "c": [f"r{ch}s"], "t": f"u{ch}v\n"}


def test_restores_only_the_characters_it_hid():
    # Escapes, and characters already there, keep their values beside a hidden U+2028.
    assert parse_frontmatter(
        '---\n"\\uE000": "\\U0000E001 \\L"\n"\u2028": "\ue002" # \u2028\n---\n'
    ) == {"\ue000": "\ue001 \u2028", "\u2028": "\ue002"}
    # Past the private-use characters, the next PyYAML reads as text are the supplementary ones: it
    # refuses U+FFFE.
    # A byte order mark is refused outside a quoted scalar, and no hidden character is one.
    private = "".join(chr(cp) for cp in range(0xE000, 0xFFFE) if cp != 0xFEFF)
    assert parse_frontmatter(f"---\na: b # {private}\u2028\n---\n") == {"a": "b"}


@pytest.mark.parametrize("escape", ["\\U00110000", "\\UFFFFFFFF"])
def test_refuses_an_escape_past_unicode(escape: str):
    with pytest.raises(FrontmatterError, match="not valid YAML"):
        parse_frontmatter(f'---\na: "{escape}"\n---\n')


def test_a_collection_as_a_flow_mapping_key_is_refused_without_reading_all_of_it():
    # Each `{` may start an implicit key; holding them all back would take quadratic time.
    started = time.monotonic()
    with pytest.raises(FrontmatterError):
        parse_frontmatter("---\na: " + "{" * 20_000 + "\n---\n")
    assert time.monotonic() - started < 10
