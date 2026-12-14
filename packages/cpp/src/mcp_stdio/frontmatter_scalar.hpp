// The YAML 1.2 Core Schema scalar resolver and character helpers shared by the skill frontmatter
// parser (spec/mcp-resources.md, S2). Internal to afd_mcp_stdio.
#pragma once

#include "afd/expected.hpp"
#include "afd/json.hpp"

#include <cstddef>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace afd::inline v0_3::mcp::surface::frontmatter_scalar {

[[nodiscard]] bool is_space_or_tab(char c) noexcept;
/// Whether `c` is `,`, `]` or `}`, which no plain scalar starts with.
[[nodiscard]] bool is_flow_closer(char c) noexcept;
[[nodiscard]] bool is_digit(char c) noexcept;
[[nodiscard]] bool is_octal_digit(char c) noexcept;
/// The value of a hexadecimal digit, or -1.
[[nodiscard]] int hex_value(char c) noexcept;
/// `text` without leading and trailing spaces and tabs.
[[nodiscard]] std::string_view trim_spaces(std::string_view text) noexcept;
/// The error for a YAML indicator S2 forbids (tag, anchor, alias, directive, reserved), or none.
[[nodiscard]] std::optional<std::string> forbidden_indicator_error(char c);
/// `text` without trailing spaces and tabs.
[[nodiscard]] std::string_view rtrim_spaces(std::string_view text) noexcept;
/// Appends the UTF-8 encoding of `cp` to `out`.
void append_utf8(std::string& out, char32_t cp);
/// Whether `line` holds only spaces, tabs and a comment.
[[nodiscard]] bool is_blank_or_comment(std::string_view line) noexcept;
/// Whether `line` has a block sequence entry indicator (`-` then whitespace or the end) at `col`.
[[nodiscard]] bool is_sequence_dash(std::string_view line, std::size_t col) noexcept;
/// Whether `line` has an explicit key indicator (`?` then whitespace or the end) at `col`.
[[nodiscard]] bool is_explicit_key(std::string_view line, std::size_t col) noexcept;
/// Whether `text` has a mapping value indicator (`:` then whitespace or the end) at `pos`.
[[nodiscard]] bool is_colon_separator(std::string_view text, std::size_t pos) noexcept;
/// Whether `line` has a flow mapping value indicator at `col`: `:` then whitespace, the end or a
/// flow indicator. Any other `:` is part of a plain scalar.
[[nodiscard]] bool is_flow_value_colon(std::string_view line, std::size_t col) noexcept;
/// The column of the first unquoted `: ` (or `:` at the end) in a block line from `start`, if
/// any before a comment.
[[nodiscard]] std::optional<std::size_t> find_block_mapping_colon(std::string_view line,
                                                                  std::size_t start);
/// An error if an implicit key, from `start` to its `:` at `colon`, is over the 1,024 characters
/// YAML 1.2 allows (sections 7.4.2 and 8.2.2). A flow mapping's own keys have no limit.
[[nodiscard]] std::optional<std::string>
implicit_key_length_error(std::string_view line, std::size_t start, std::size_t colon);
/// A line's indentation (its leading spaces) and the column where its content starts.
struct IndentedLine {
    std::size_t indent;
    std::size_t content;
};
/// The indentation and content column of `line`. YAML 1.2 lets tabs follow the indentation as
/// separation once the spaces reach past `parent_indent` (`a:` then `  <TAB>b`); before that a tab
/// stands in for indentation and is refused.
[[nodiscard]] Expected<IndentedLine> indented_line(std::string_view line,
                                                   std::size_t parent_indent);
/// An error if a line after `first_line`, up to `last_line`, of a flow collection or quoted scalar
/// has content not indented past `parent_indent` with spaces: its continuation lines belong to its
/// node, as a plain scalar's do. A line a quoted scalar continues onto (`quoted_lines`) is exempt
/// only when empty with its tabs after enough spaces; any other empty or comment line is exempt. A
/// flow collection's last line may sit at `parent_indent` when it starts with the collection's own
/// closing bracket, at `closer_col`.
[[nodiscard]] std::optional<std::string>
continuation_indent_error(const std::vector<std::string_view>& lines,
                          const std::vector<bool>& quoted_lines, std::size_t first_line,
                          std::size_t last_line, std::optional<std::size_t> closer_col,
                          std::size_t parent_indent);
/// ` (line N)`: the line of SKILL.md where the YAML line at `index` is. The YAML's first line is
/// line 2, just after the opening `---`.
[[nodiscard]] std::string on_line(std::size_t index);
/// Why a byte order mark is refused: YAML 1.2 lets only a quoted scalar hold one (#4118).
inline constexpr std::string_view byte_order_mark_message =
    "a byte order mark is not allowed in YAML except inside a quoted scalar or at the start of a "
    "line outside the document";
/// Where a quoted scalar runs, from its opening quote to just past its closing one.
struct QuotedSpan {
    std::size_t first_line;
    std::size_t first_col;
    std::size_t end_line;
    std::size_t end_col;
};
/// An error if a byte order mark in `lines` is outside every span of `quoted`, which are in
/// document order (a span may repeat). The line scan dropped or refused every mark outside the
/// document already.
[[nodiscard]] std::optional<std::string>
byte_order_mark_error(const std::vector<std::string_view>& lines,
                      const std::vector<QuotedSpan>& quoted);
/// What a block scalar does with its trailing line breaks: `|`, `|-` or `|+`.
enum class BlockChomp { clip, strip, keep };
/// A block scalar's text from its lines without their indentation, folded for `>`.
[[nodiscard]] std::string join_block_scalar(const std::vector<std::string_view>& content_lines,
                                            bool folded, BlockChomp chomp);
/// The directives read before a document's `--- ` line.
struct Directives {
    bool yaml = false;                    // a `%YAML` was read
    std::vector<std::string> tag_handles; // the handles `%TAG` lines named
};
/// An error if `line`, which starts with `%`, is not a YAML 1.2 directive (section 6.8): `%YAML`
/// with one version, `%TAG` with a handle and a prefix, or another name with any parameters, then
/// at most a comment. A second `%YAML`, or a second `%TAG` for one handle, is refused too.
[[nodiscard]] std::optional<std::string> directive_error(std::string_view line,
                                                         Directives& directives);
/// A plain scalar resolved with the YAML 1.2 Core Schema (section 10.3.2), refusing non-finite
/// numbers.
[[nodiscard]] Expected<Json> resolve_plain_scalar(std::string_view raw);

} // namespace afd::inline v0_3::mcp::surface::frontmatter_scalar
