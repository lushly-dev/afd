// Dedicated YAML 1.2 Core frontmatter parser tests (spec/mcp-resources.md, S2).
#include <string>
#include <utility>

#include "mcp_stdio/frontmatter.hpp"
#include "problem.hpp"
#include <doctest.h>

// Named, not anonymous: unity builds combine test translation units.
namespace frontmatter_test {

using afd::Json;
using afd::mcp::surface::parse_skill_frontmatter;

TEST_CASE("YAML 1.2 Core scalar resolution keeps dates and YAML 1.1 booleans as strings") {
    const std::string doc = "---\n"
                            "name: demo-skill\n"
                            "description: Tests YAML 1.2 Core scalars.\n"
                            "date: 2026-11-01\n"
                            "yes_str: yes\n"
                            "no_str: no\n"
                            "on_str: on\n"
                            "off_str: off\n"
                            "bool_t: true\n"
                            "bool_T: True\n"
                            "bool_f: FALSE\n"
                            "null_tilde: ~\n"
                            "null_word: Null\n"
                            "null_empty:\n"
                            "int_dec: -42\n"
                            "int_leading_zero: 010\n"
                            "int_oct: 0o755\n"
                            "int_hex: 0x1f\n"
                            "float_std: 3.14\n"
                            "float_dot: .5\n"
                            "float_exp: 1e3\n"
                            "quoted_num: \"42\"\n"
                            "single_quote: 'it''s fine'\n"
                            "---\n"
                            "# Body\n";

    const auto parsed = parse_skill_frontmatter(doc);
    REQUIRE_MESSAGE(parsed.has_value(), afd_test::problem(parsed));
    CHECK((*parsed)["date"] == "2026-11-01");
    CHECK((*parsed)["yes_str"] == "yes");
    CHECK((*parsed)["no_str"] == "no");
    CHECK((*parsed)["on_str"] == "on");
    CHECK((*parsed)["off_str"] == "off");
    CHECK((*parsed)["bool_t"] == true);
    CHECK((*parsed)["bool_T"] == true);
    CHECK((*parsed)["bool_f"] == false);
    CHECK((*parsed)["null_tilde"].is_null());
    CHECK((*parsed)["null_word"].is_null());
    CHECK((*parsed)["null_empty"].is_null());
    CHECK((*parsed)["int_dec"] == -42);
    CHECK((*parsed)["int_leading_zero"] == 10);
    CHECK((*parsed)["int_oct"] == 493);
    CHECK((*parsed)["int_hex"] == 31);
    CHECK((*parsed)["float_std"] == doctest::Approx(3.14));
    CHECK((*parsed)["float_dot"] == doctest::Approx(0.5));
    CHECK((*parsed)["float_exp"] == doctest::Approx(1000.0));
    CHECK((*parsed)["quoted_num"] == "42");
    CHECK((*parsed)["single_quote"] == "it's fine");
}

TEST_CASE("block mappings, sequences, flow collections, block scalars and CRLF fences") {
    const std::string doc = "---\r\n"
                            "name: complex-skill\r\n"
                            "description: >-\r\n"
                            "  First line\r\n"
                            "  second line.\r\n"
                            "literal: |\r\n"
                            "  a\r\n"
                            "  b\r\n"
                            "tags:\r\n"
                            "- alpha\r\n"
                            "- beta\r\n"
                            "items:\r\n"
                            "  - key: one\r\n"
                            "    count: 1\r\n"
                            "  - key: two\r\n"
                            "    count: 2\r\n"
                            "flow: {list: [1, \"a\\nb\", '\\u0041'], nested: {ok: true}}\r\n"
                            "escaped: \"line1\\nline2\\u0041\"\r\n"
                            "---\r\n"
                            "Body\r\n";

    const auto parsed = parse_skill_frontmatter(doc);
    REQUIRE_MESSAGE(parsed.has_value(), afd_test::problem(parsed));
    CHECK((*parsed)["description"] == "First line second line.");
    CHECK((*parsed)["literal"] == "a\nb\n");
    CHECK((*parsed)["tags"] == Json::array({"alpha", "beta"}));
    CHECK((*parsed)["items"] ==
          Json::array({Json{{"key", "one"}, {"count", 1}}, Json{{"key", "two"}, {"count", 2}}}));
    CHECK((*parsed)["flow"] ==
          Json{{"list", Json::array({1, "a\nb", "\\u0041"})}, {"nested", {{"ok", true}}}});
    CHECK((*parsed)["escaped"] == "line1\nline2A");
}

TEST_CASE("frontmatter refuses S2 violations: fences, tags, anchors, aliases, duplicates, "
          "non-string keys, non-finite numbers, depth > 64 and bad UTF-8") {
    // Missing opening / closing fences and bare CR.
    CHECK_FALSE(parse_skill_frontmatter("# No frontmatter\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nname: a\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nname: a\n...\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nname: a\rb\n---\n").has_value());
    // Not a mapping.
    CHECK_FALSE(parse_skill_frontmatter("---\n- a\n- b\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\n---\n").has_value());
    // Tags, anchors, aliases, directives.
    CHECK_FALSE(parse_skill_frontmatter("---\nname: !!str hello\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nname: &n hello\ndescription: *n\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\n%YAML 1.2\nname: hello\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: [!custom x]\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: {k: &anc 1}\n---\n").has_value());
    // Duplicate keys (block and flow).
    CHECK_FALSE(parse_skill_frontmatter("---\nname: a\nname: b\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: {x: 1, x: 2}\n---\n").has_value());
    // Non-string mapping keys.
    CHECK_FALSE(parse_skill_frontmatter("---\n123: value\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\ntrue: value\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nnull: value\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: {1: x}\n---\n").has_value());
    // Non-finite numbers and huge integer overflow (> double max).
    CHECK_FALSE(parse_skill_frontmatter("---\nx: .inf\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nx: -.Inf\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nx: .NaN\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nx: 1e400\n---\n").has_value());
    CHECK_FALSE(
        parse_skill_frontmatter("---\nx: " + std::string(500, '9') + "\n---\n").has_value());
    // Invalid UTF-8 and surrogate escape.
    CHECK_FALSE(parse_skill_frontmatter("---\nname: \xFF\xFE\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\nname: \"\\uD800\"\n---\n").has_value());

    // Depth 64 allowed (1 root mapping + 63 nested arrays = 64 levels), depth 65 rejected.
    const std::string depth_64 =
        "---\na: " + std::string(63, '[') + "1" + std::string(63, ']') + "\n---\n";
    CHECK(parse_skill_frontmatter(depth_64).has_value());
    const std::string depth_65 =
        "---\na: " + std::string(64, '[') + "1" + std::string(64, ']') + "\n---\n";
    CHECK_FALSE(parse_skill_frontmatter(depth_65).has_value());

    // YAML 1.2 differential cases: unquoted `: ` in plain scalar is invalid; `#` stops
    // continuation; block scalar `#` requires whitespace; flow-seq single-pair mappings and
    // explicit string keys are valid (while non-string explicit keys are refused).
    CHECK_FALSE(parse_skill_frontmatter("---\ndescription: greet: everyone\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: b: c\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: b:\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: |# bad\n  hi\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\n? [1, 2]\n: bad\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\n? 123\n: bad\n---\n").has_value());
    CHECK_FALSE(parse_skill_frontmatter("---\na: hello # comment\n  world\n---\n").has_value());

    const auto ok_comment = parse_skill_frontmatter("---\na: b # ok: note\n---\n");
    REQUIRE_MESSAGE(ok_comment.has_value(), afd_test::problem(ok_comment));
    CHECK((*ok_comment)["a"] == "b");

    const auto ok_blk_comment = parse_skill_frontmatter("---\na: | # ok\n  hi\n---\n");
    REQUIRE_MESSAGE(ok_blk_comment.has_value(), afd_test::problem(ok_blk_comment));
    CHECK((*ok_blk_comment)["a"] == "hi\n");

    const auto ok_flow_pair =
        parse_skill_frontmatter("---\nmetadata: [role: editor, level: 2]\n---\n");
    REQUIRE_MESSAGE(ok_flow_pair.has_value(), afd_test::problem(ok_flow_pair));
    CHECK((*ok_flow_pair)["metadata"] ==
          Json::array({Json{{"role", "editor"}}, Json{{"level", 2}}}));

    const auto ok_explicit =
        parse_skill_frontmatter("---\nname: demo\n? description\n: hello\n---\n");
    REQUIRE_MESSAGE(ok_explicit.has_value(), afd_test::problem(ok_explicit));
    CHECK((*ok_explicit)["description"] == "hello");
}

// YAML 1.2 lets a tab separate tokens and sit inside a plain scalar, but never indent (YAML 1.2.2,
// sections 6.1 to 6.3). The answers are the ones Rust's saphyr-parser and TypeScript's yaml agree
// on.
TEST_CASE("frontmatter accepts a tab that separates") {
    const auto read = [](const std::string& yaml) {
        return parse_skill_frontmatter("---\n" + yaml + "\n---\n");
    };
    const std::pair<std::string, Json> accepted[] = {
        {"a:\tb", Json{{"a", "b"}}},
        {"{a:\tb}", Json{{"a", "b"}}},
        {"{?\tkey: value}", Json{{"key", "value"}}},
        {"{? key: value}", Json{{"key", "value"}}},
        {"a: {? b}", Json{{"a", Json{{"b", nullptr}}}}},
        {"a: [x -]", Json{{"a", Json::array({"x -"})}}},
        {"a: x\ty", Json{{"a", "x\ty"}}},
        {"a:\n- \tx", Json{{"a", Json::array({"x"})}}},
        {"a: b\n\t\nc: d", Json{{"a", "b"}, {"c", "d"}}},
        // After a line's indentation, a tab separates (#3644).
        {"a:\n  \tb", Json{{"a", "b"}}},
        {"a:\n \tb", Json{{"a", "b"}}},
        {"a:\n  \t[x]", Json{{"a", Json::array({"x"})}}},
        {"a:\n  \t\"q\"", Json{{"a", "q"}}},
        {"a:\n  - \n   \tx", Json{{"a", Json::array({"x"})}}},
        {"a: x\n  \ty", Json{{"a", "x y"}}},
        {"a: x\n  \t- y", Json{{"a", "x - y"}}},
        {"a:\n  \tfoo\n bar", Json{{"a", "foo bar"}}},
        {"a:\n  - x\n   \tmore", Json{{"a", Json::array({"x more"})}}},
        // A block scalar's indentation counts from its node, not from its header's line, so
        // content keeps every space past it.
        {"a:\n  \t|\n   x", Json{{"a", "x\n"}}},
        {"a:\n  \t|2\n  \t", Json{{"a", "\t\n"}}},
        {"a:\n  \t|2\n   x", Json{{"a", " x\n"}}},
        {"a:\n   |2\n   x", Json{{"a", " x\n"}}},
        {"a:\n    x\n  y", Json{{"a", "x y"}}},
        // A flow collection's comment and empty lines need no indentation.
        {"a:\n [\n#\n ]", Json{{"a", Json::array()}}},
        {"a:\n  [\n\t\n  ]", Json{{"a", Json::array()}}},
        {"a:\n \t|2\n  \t#", Json{{"a", "\t#\n"}}},
        // Inside a quoted scalar in a flow collection, `#` is text and a `'` in a plain one opens
        // nothing.
        {"a:\n  [\"x\n   #\n   y\"]", Json{{"a", Json::array({"x # y"})}}},
        {"a:\n  [it's,\n  b]", Json{{"a", Json::array({"it's", "b"})}}},
        {"a:\n [a?'b,\n#\n c]", Json{{"a", Json::array({"a?'b", "c"})}}},
        {"a: {'x\n  y': v}", Json{{"a", Json{{"x y", "v"}}}}},
    };
    for (const auto& [yaml, expected] : accepted) {
        const auto parsed = read(yaml);
        REQUIRE_MESSAGE(parsed.has_value(), yaml, ": ", afd_test::problem(parsed));
        CHECK_MESSAGE(*parsed == expected, yaml);
    }
}

TEST_CASE("frontmatter refuses a tab that indents, and a non-string explicit flow key") {
    const std::string refused[] = {
        "a:\n\tb: c",
        "a:\n\t- x",
        "a:\n\tb",
        "a: x\n\ty",
        "a:\n  \tb: c",
        "a:\n  b: c\n  \tmore",
        "a:\n  b:\n\t\tc",
        "{? [x]: y}",
        "{? -}",
        "{?\t-}",
        "a:\n  \t}",
        "a:\n  \t, x",
        // A tab before a block scalar's indentation, even on an empty line (Y79Y/000).
        "a: |2\n \t",
        "foo: |\n\t\nbar: 1",
        "a:\n \t|2\n \t",
        // Continuation lines of a value on its own line are indented past its node.
        "a:\n \t[\nx]",
        "a:\n \t\"x\ny\"",
        // A comment starts only after whitespace.
        "a: []#bad",
        "a:\n \t\"hi\"#bad",
        // No plain scalar starts with a flow closer or an indicator before whitespace.
        "a: ]",
        "a: ,x",
        "]a: x",
        "a:\n   ]x\n y",
        "a: - x",
        "a: [-]",
        "a:\n \t[-]",
        "a:\n \t[[]#x\n ]",
        "{#e: x}",
        "a: [x,# c\n  y]",
        "a:\n \t{x: ? x}",
        "a:\n  \t\"x\n\t\n  y\"",
        "a:\n \t|2\n \t#",
        "a:\n \t[\"x\n#\n y\"]",
        "a:\n  k:\n   \t[a?'b, ['x\n#\n   y']]",
        "a: ['x\n  y': v]",
        "a:\n \t['x\n y': v]",
        "a:\n \t[\"x\n\t\n y\"]",
    };
    for (const auto& yaml : refused) {
        CHECK_MESSAGE(!parse_skill_frontmatter("---\n" + yaml + "\n---\n").has_value(), yaml);
    }
}

TEST_CASE("frontmatter reads the YAML 1.2 forms of #3644") {
    const auto read = [](const std::string& yaml) {
        return parse_skill_frontmatter("---\n" + yaml + "\n---\n");
    };
    const std::pair<std::string, Json> accepted[] = {
        // An explicit key in a flow sequence is a single-pair mapping.
        {"a: [? x]", Json{{"a", Json::array({Json{{"x", nullptr}}})}}},
        {"a: [? x: y, z]", Json{{"a", Json::array({Json{{"x", "y"}}, "z"})}}},
        {"a: [? x\n : y]", Json{{"a", Json::array({Json{{"x", "y"}}})}}},
        {"a: [? 'x\n y':z]", Json{{"a", Json::array({Json{{"x y", "z"}}})}}},
        // In flow context `?` and `:` are indicators only before whitespace or a flow indicator.
        {"{? ?k}", Json{{"?k", nullptr}}},
        {"{? :k}", Json{{":k", nullptr}}},
        {"{?\t?: }", Json{{"?", nullptr}}},
        {"{a\n:b}", Json{{"a :b", nullptr}}},
        {"a: [x\n :y]", Json{{"a", Json::array({"x :y"})}}},
        {"{a:[b]}", Json{{"a", Json::array({"b"})}}},
        // A plain scalar's continuation may start with `- `.
        {"a: x\n - y\n  - z", Json{{"a", "x - y - z"}}},
        {"a:\n- x\n - y\n- z", Json{{"a", Json::array({"x - y", "z"})}}},
        {"a: x\n -", Json{{"a", "x -"}}},
        // The line that closes a flow collection may sit at its block's indentation, on its key's
        // line (as before) or on its own.
        {"a: [\n]", Json{{"a", Json::array()}}},
        {"a:\n  {x: y\n}", Json{{"a", Json{{"x", "y"}}}}},
        // An explicit key's value may be a compact collection.
        {"? a\n: - c\n  - d", Json{{"a", Json::array({"c", "d"})}}},
        {"? a\n: b: c\n  d: e", Json{{"a", Json{{"b", "c"}, {"d", "e"}}}}},
        {"? a\n: 'b': c", Json{{"a", Json{{"b", "c"}}}}},
        {"? a\n:\n- x", Json{{"a", Json::array({"x"})}}},
        {"? \"k\n z\"\n: v", Json{{"k z", "v"}}},
        // A `...` line ends the document.
        {"a: x\n...", Json{{"a", "x"}}},
        {"a: |+\n x\n\n... # end\n\n# c", Json{{"a", "x\n\n"}}},
        {"{a: x\n}\n...", Json{{"a", "x"}}},
        {"a: x\n ...", Json{{"a", "x ..."}}},
        {"...: 1", Json{{"...", 1}}},
        // A `---` with whitespace after it may start the document.
        {"--- \na: b", Json{{"a", "b"}}},
        {"# c\n\n---\t# i\na: b", Json{{"a", "b"}}},
        {"--- {a:\n b}", Json{{"a", "b"}}},
        // A byte order mark may start the YAML or come between its comments and its document.
        {"\xEF\xBB\xBF"
         "a: b\nc: d",
         Json{{"a", "b"}, {"c", "d"}}},
        {"\xEF\xBB\xBF{a: b}", Json{{"a", "b"}}},
        {"# c\n\xEF\xBB\xBF"
         "a: b",
         Json{{"a", "b"}}},
        // Directives may come before a `--- ` line, with comments among them.
        {"%YAML 1.2\n--- \na: b", Json{{"a", "b"}}},
        {"# c\n%YAML 1.2 # v\n\n%TAG !e! tag:e.com,2000:\n--- {a: b}", Json{{"a", "b"}}},
        {"%FOO bar\n%YAML 1.1\n---\t# c\na: b", Json{{"a", "b"}}},
        {"\xEF\xBB\xBF%YAML 1.2\n--- \na: b", Json{{"a", "b"}}},
        {"a: |\n  %x", Json{{"a", "%x\n"}}},
        // A tab may precede a flow mapping that is the whole document.
        {"\t{a: b}", Json{{"a", "b"}}},
    };
    for (const auto& [yaml, expected] : accepted) {
        const auto parsed = read(yaml);
        REQUIRE_MESSAGE(parsed.has_value(), yaml, ": ", afd_test::problem(parsed));
        CHECK_MESSAGE(*parsed == expected, yaml);
    }
    const std::string refused[] = {
        // Continuation lines of a value on its key's line are indented past its block.
        "a: [\ny]",
        "a: {\nx: 2}",
        "a: [[\n]]",
        "a:\n  b: [\n ]",
        "a:\n - [\n]",
        "a: [\n\tx]",
        "a: \"x\ny\"",
        "a: 'x\n'",
        "a: 'x\n\t\n y'",
        "a:\n  h: 'i\n j'",
        "a:\n- 'x\ny'",
        // A key without `?` is on one line.
        "\"k\n z\": v",
        "a:\n- \"k\n   z\": v",
        "a:\n  'k\n   z': v",
        // A compact sequence's indentation is spaces, and so is a `:`'s compact mapping's.
        "a:\n-\t-",
        "a:\n-\t- x",
        "? a\n:\t- x",
        "? a\n:\tb: c",
        // A document marker ends the document wherever its line is, and only one is read.
        "a: x\n...\nb: y",
        "a: x\n... b",
        "a: 'x\n...'",
        "{a: x\n...\n}",
        "a: x\n--- y: 1",
        "{a: 'x\n--- y'}",
        "{\n\n--- x}",
        "--- a: x",
        "--- x",
        "--- \n--- \na: b",
        "--- \n\xEF\xBB\xBF"
        "a: b",
        "--- \n# c\n\xEF\xBB\xBF"
        "a: b",
        "a: b\n--- ",
        "a: b\n...\n--- # c",
        "...",
        // A directive needs a `--- ` line after it, comes before the document and is not
        // repeated.
        "%YAML 1.2",
        "%YAML 1.2\na: b",
        "%YAML 1.2\n...",
        "%YAML 1.2\n%YAML 1.2\n--- \na: b",
        "--- \n%YAML 1.2",
        "a: b\n%x: y",
        "a: b\n...\n%YAML 1.2",
        " %YAML 1.2\n--- \na: b",
        // A lone `?` starts no flow scalar, and `|` and `>` start no plain one.
        "a: [?]",
        "a: [? ]",
        "a: [? , x]",
        "a: [? 1]",
        "a: [? [x]]",
        "a: [? x}",
        "{? ?}",
        "|a: x",
        ">a: x",
        "a: [|]",
    };
    for (const auto& yaml : refused) {
        CHECK_MESSAGE(!read(yaml).has_value(), yaml);
    }
    // An implicit key is at most 1,024 characters, not bytes, up to its `:`. An explicit key and a
    // flow mapping's have no limit.
    const std::string a(1020U, 'a');
    std::string e;
    for (int i = 0; i < 1024; ++i) {
        e += "\xC3\xA9";
    }
    for (const auto& yaml : {a + "aaaa: x", e + ": x", "'" + a + "aa': x", "b: [" + a + "aaaa: x]",
                             "? " + a + a + "\n: x", "{" + a + a + ": x}"}) {
        CHECK_MESSAGE(read(yaml).has_value(), yaml);
    }
    for (const auto& yaml : {a + "aaaaa: x", a + "aaaa : x", e + "a: x", "'" + a + "aaa': x",
                             "b:\n- " + a + "aaaaa: x", "b: [" + a + "aaaaa: x]"}) {
        CHECK_MESSAGE(!read(yaml).has_value(), yaml);
    }
    // Many lines that start with a byte order mark take time in step with their number.
    std::string marks = std::string(100000U, '\n') + "a: b\n";
    for (int i = 0; i < 100000; ++i) {
        marks += "\xEF\xBB\xBF\n";
    }
    CHECK_FALSE(read(marks).has_value());
    // A leading marker keeps the line numbers.
    const auto repeated = read("--- \na: 1\na: 2");
    REQUIRE_FALSE(repeated.has_value());
    CHECK(repeated.error() == "duplicate key 'a' in skill frontmatter (line 4)");
    const auto after_directive = read("%YAML 1.2\n--- \na: 1\na: 2");
    REQUIRE_FALSE(after_directive.has_value());
    CHECK(after_directive.error() == "duplicate key 'a' in skill frontmatter (line 5)");
    // A flow sequence's explicit pair is a level of nesting, as its implicit one is.
    const auto nested = [&](std::size_t levels) {
        return read("a: " + std::string(levels, '[') + "? x" + std::string(levels, ']'));
    };
    CHECK(nested(62U).has_value());
    CHECK_FALSE(nested(63U).has_value());
}

TEST_CASE("frontmatter leaves a % within the document to the parser") {
    // A flow mapping's scalar may continue on a line that starts with `%`.
    for (const std::string yaml : {"{a: \"x\n%y\"}", "--- {a: 'x\n%y'}", "{a: x\n%y}"}) {
        const auto parsed = parse_skill_frontmatter("---\n" + yaml + "\n---\n");
        REQUIRE_MESSAGE(parsed.has_value(), yaml, ": ", afd_test::problem(parsed));
        const Json expected{{"a", "x %y"}};
        CHECK_MESSAGE(*parsed == expected, yaml);
    }
}

TEST_CASE("frontmatter reads a directive only in YAML 1.2's form") {
    const auto read = [](const std::string& yaml) {
        return parse_skill_frontmatter("---\n" + yaml + "\n--- \na: b\n---\n");
    };
    const auto named = read("%TAG !e-1! tag:e.com,2000:\n%TAG !e_! !x%2F\n%YAMLX 1 2");
    REQUIRE_MESSAGE(named.has_value(), afd_test::problem(named));
    const Json expected{{"a", "b"}};
    CHECK(*named == expected);
    for (const std::string yaml :
         {"%", "%YAML", "%YAML abc", "%YAML 1.2 extra", "%TAG !e!", "%TAG e tag:e.com,2000:"}) {
        CHECK_MESSAGE(!read(yaml).has_value(), yaml);
    }
}

TEST_CASE("frontmatter refuses a %TAG prefix that is not URI characters") {
    for (const std::string prefix : {"{x", "x%zz", "x\xC3\xA9"}) {
        CHECK_MESSAGE(
            !parse_skill_frontmatter("---\n%TAG !e! " + prefix + "\n--- \na: b\n---\n").has_value(),
            prefix);
    }
}

TEST_CASE("frontmatter refuses a second %TAG for one handle") {
    CHECK_FALSE(
        parse_skill_frontmatter("---\n%TAG ! !foo\n%TAG ! !bar\n--- \na: b\n---\n").has_value());
}

TEST_CASE("frontmatter refuses a byte order mark between a directive and its start marker") {
    CHECK_FALSE(
        parse_skill_frontmatter("---\n%YAML 1.2\n\xEF\xBB\xBF--- \na: b\n---\n").has_value());
}

TEST_CASE("frontmatter refuses a byte order mark outside a quoted scalar") {
    // YAML 1.2 lets only a quoted scalar hold one, but for one that starts a line outside the
    // document (#4118).
    const auto read = [](const std::string& yaml) {
        return parse_skill_frontmatter("---\n" + yaml + "\n---\n");
    };
    const std::string bom = "\xEF\xBB\xBF";
    const std::pair<std::string, Json> kept[] = {
        {"a: 'x" + bom + "y'", Json{{"a", "x" + bom + "y"}}},
        {"a: \"x\n  " + bom + "y\"", Json{{"a", "x " + bom + "y"}}},
        {"a: 'x\n  " + bom + "y'", Json{{"a", "x " + bom + "y"}}},
        {"\"x" + bom + "y\": b", Json{{"x" + bom + "y", "b"}}},
        {"a: [\"x" + bom + "y\"]", Json{{"a", Json::array({"x" + bom + "y"})}}},
        {"a: b\n...\n" + bom + "# end", Json{{"a", "b"}}},
        {"a: \"\xF0\x9F\x98\x80" + bom + "y\"", Json{{"a", "\xF0\x9F\x98\x80" + bom + "y"}}},
        {"--- {a: \"x" + bom + "y\"}", Json{{"a", "x" + bom + "y"}}},
    };
    for (const auto& [yaml, expected] : kept) {
        const auto parsed = read(yaml);
        REQUIRE_MESSAGE(parsed.has_value(), yaml, ": ", afd_test::problem(parsed));
        CHECK_MESSAGE(*parsed == expected, yaml);
    }
    for (const auto& yaml :
         {"a: b\n" + bom + "c: d", "a: x" + bom + "y", "a: |\n  " + bom + "d", "x" + bom + "y: b",
          "a: [x" + bom + "y]", "a: b" + bom, "a: b\n" + bom + "# c", "a: b # x" + bom,
          "a: b\n" + bom, "a:\n  " + bom + "b: c", "--- # x" + bom + "\na: b", bom + bom + "a: b",
          "# x" + bom + "\na: b", "a: b\n...\n# x" + bom, "a: b\n... # x" + bom,
          "%YAML 1.2 # x" + bom + "\n--- \na: b"}) {
        CHECK_MESSAGE(!read(yaml).has_value(), yaml);
    }
    const auto refused = read("a: b\nc: x" + bom);
    REQUIRE_FALSE(refused.has_value());
    CHECK(refused.error() ==
          "a byte order mark is not allowed in YAML except inside a quoted scalar or at the start "
          "of a line outside the document (line 3)");
}

TEST_CASE("frontmatter names the SKILL.md line of a repeated key") {
    const auto error = [](const std::string& doc) {
        const auto parsed = parse_skill_frontmatter(doc);
        REQUIRE_FALSE(parsed.has_value());
        return parsed.error();
    };
    CHECK(error("---\na: 1\na: |\n  text\n---\n") ==
          "duplicate key 'a' in skill frontmatter (line 3)");
    CHECK(error("---\nx:\n  a: 1\n  a: 2\n---\n") ==
          "duplicate key 'a' in skill frontmatter (line 4)");
    CHECK(error("---\na: {k: 1,\n  k: 2}\n---\n") ==
          "duplicate key 'k' in skill frontmatter (line 3)");
    CHECK(error("---\n? a\n: 1\n? a\n: 2\n---\n") ==
          "duplicate key 'a' in skill frontmatter (line 4)");
    CHECK(error("---\na: 1\n?\n  a\n: 2\n---\n") ==
          "duplicate key 'a' in skill frontmatter (line 4)");
    CHECK(error("---\n{a: 1, ?\n  a: 2}\n---\n") ==
          "duplicate key 'a' in skill frontmatter (line 3)");
}

TEST_CASE("an escaped line break preserves preceding spaces and subsequent empty lines") {
    const std::string doc = "---\n"
                            "joined: \"hello   \\\n  world\"\n"
                            "one: \"hello\\\n\n  world\"\n"
                            "spaces: \"hello   \\\n\n  world\"\n"
                            "two: \"hello\\\n\n\n  world\"\n"
                            "---\n";
    const auto parsed = parse_skill_frontmatter(doc);
    REQUIRE(parsed.has_value());
    CHECK((*parsed)["joined"] == "hello   world");
    CHECK((*parsed)["one"] == "hello\nworld");
    CHECK((*parsed)["spaces"] == "hello   \nworld");
    CHECK((*parsed)["two"] == "hello\n\nworld");
}

} // namespace frontmatter_test
