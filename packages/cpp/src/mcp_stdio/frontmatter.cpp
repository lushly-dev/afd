#include "mcp_stdio/frontmatter.hpp"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "detail/utf8.hpp"
#include "mcp_stdio/frontmatter_scalar.hpp"

namespace afd::inline v0_3::mcp::surface {
namespace {

// Character and line helpers and the scalar resolver, in frontmatter_scalar.cpp.
using frontmatter_scalar::append_utf8;
using frontmatter_scalar::BlockChomp;
using frontmatter_scalar::continuation_indent_error;
using frontmatter_scalar::find_block_mapping_colon;
using frontmatter_scalar::forbidden_indicator_error;
using frontmatter_scalar::hex_value;
using frontmatter_scalar::implicit_key_length_error;
using frontmatter_scalar::indented_line;
using frontmatter_scalar::is_blank_or_comment;
using frontmatter_scalar::is_colon_separator;
using frontmatter_scalar::is_digit;
using frontmatter_scalar::is_explicit_key;
using frontmatter_scalar::is_flow_closer;
using frontmatter_scalar::is_flow_value_colon;
using frontmatter_scalar::is_octal_digit;
using frontmatter_scalar::is_sequence_dash;
using frontmatter_scalar::is_space_or_tab;
using frontmatter_scalar::join_block_scalar;
using frontmatter_scalar::on_line;
using frontmatter_scalar::resolve_plain_scalar;
using frontmatter_scalar::rtrim_spaces;
using frontmatter_scalar::trim_spaces;

constexpr std::size_t max_frontmatter_bytes = std::size_t{16} << 20;

class FrontmatterParser {
public:
    explicit FrontmatterParser(std::vector<std::string_view> lines)
        : lines_(std::move(lines)), quoted_lines_(lines_.size(), false) {}

    Expected<Json> parse_document() {
        auto value = parse_mapping_document();
        if (value) {
            if (auto error = frontmatter_scalar::byte_order_mark_error(lines_, quoted_spans_)) {
                return unexpected(std::move(*error));
            }
        }
        return value;
    }

private:
    std::vector<std::string_view> lines_;
    std::vector<bool> quoted_lines_; // lines a quoted scalar continues onto
    std::vector<frontmatter_scalar::QuotedSpan> quoted_spans_;
    std::size_t line_idx_ = 0;

    Expected<Json> parse_mapping_document() {
        skip_blank_and_comments();
        if (eof()) {
            return unexpected(std::string("SKILL.md frontmatter must be a YAML mapping"));
        }
        const std::string_view first = lines_[line_idx_];
        std::size_t col = first.find_first_not_of(" \t");
        if (first[col] == '{') { // in no block, so tabs may precede it
            auto value = parse_flow_value(col, 1U);
            if (!value) {
                return value;
            }
            value = end_node(std::move(*value), col);
            if (!value) {
                return value;
            }
            skip_blank_and_comments();
            if (!eof()) {
                return unexpected(
                    std::string("unexpected trailing content in SKILL.md frontmatter"));
            }
            return value;
        }
        const auto indent = line_indent(first);
        if (!indent) {
            return unexpected(indent.error());
        }
        if (auto err = forbidden_indicator_error(first[*indent])) {
            return unexpected(std::move(*err));
        }
        if (first[*indent] == '[' || is_sequence_dash(first, *indent)) {
            return unexpected(std::string("SKILL.md frontmatter must be a YAML mapping"));
        }
        auto mapping = parse_block_mapping(*indent, 1U);
        if (!mapping) {
            return unexpected(mapping.error());
        }
        skip_blank_and_comments();
        if (!eof()) {
            return unexpected(std::string("unexpected trailing content in SKILL.md frontmatter"));
        }
        return mapping;
    }

    void advance_in_quote() {
        ++line_idx_;
        if (line_idx_ < quoted_lines_.size()) {
            quoted_lines_[line_idx_] = true;
        }
    }

    [[nodiscard]] bool eof() const noexcept { return line_idx_ >= lines_.size(); }

    void skip_blank_and_comments() noexcept {
        while (!eof() && is_blank_or_comment(lines_[line_idx_])) {
            ++line_idx_;
        }
    }

    static Expected<std::size_t> line_indent(std::string_view line) {
        std::size_t indent = 0;
        while (indent < line.size() && line[indent] == ' ') {
            ++indent;
        }
        if (indent < line.size() && line[indent] == '\t') {
            return unexpected(std::string("tabs are not allowed for indentation in YAML"));
        }
        return indent;
    }

    std::optional<std::string> expect_line_end(std::size_t col) const {
        if (eof()) {
            return std::nullopt;
        }
        const std::string_view line = lines_[line_idx_];
        const std::size_t end = col;
        while (col < line.size() && is_space_or_tab(line[col])) {
            ++col;
        }
        // A comment starts only after whitespace: `[]#x` is not `[]` and a comment.
        if (col < line.size() && (line[col] != '#' || (col == end && end > 0U))) {
            return std::string("unexpected trailing characters on YAML line");
        }
        return std::nullopt;
    }

    // --- Quoted strings (may span multiple lines) ---------------------------------------------

    Expected<std::string> parse_single_quoted(std::size_t& col) {
        if (eof() || col >= lines_[line_idx_].size() || lines_[line_idx_][col] != '\'') {
            return unexpected(std::string("expected single-quoted string"));
        }
        const std::size_t first_line = line_idx_;
        const std::size_t first_col = col;
        ++col;
        std::string out;
        while (true) {
            const std::string_view line = lines_[line_idx_];
            while (col < line.size()) {
                if (line[col] == '\'') {
                    if (col + 1U < line.size() && line[col + 1U] == '\'') {
                        out.push_back('\'');
                        col += 2U;
                        continue;
                    }
                    ++col;
                    quoted_spans_.push_back({first_line, first_col, line_idx_, col});
                    return out;
                }
                out.push_back(line[col]);
                ++col;
            }
            // Fold across newline(s): trim trailing spaces from out, count empty lines.
            while (!out.empty() && is_space_or_tab(out.back())) {
                out.pop_back();
            }
            std::size_t newlines = 0;
            while (true) {
                advance_in_quote();
                ++newlines;
                if (eof()) {
                    return unexpected(std::string("unterminated single-quoted string"));
                }
                const std::string_view next = lines_[line_idx_];
                col = 0;
                while (col < next.size() && is_space_or_tab(next[col])) {
                    ++col;
                }
                if (col < next.size()) {
                    break;
                }
            }
            if (newlines == 1U) {
                out.push_back(' ');
            } else {
                out.append(newlines - 1U, '\n');
            }
        }
    }

    Expected<std::string> parse_double_quoted(std::size_t& col) {
        if (eof() || col >= lines_[line_idx_].size() || lines_[line_idx_][col] != '"') {
            return unexpected(std::string("expected double-quoted string"));
        }
        const std::size_t first_line = line_idx_;
        const std::size_t first_col = col;
        ++col;
        std::string out;
        std::size_t protected_len = 0;
        while (true) {
            const std::string_view line = lines_[line_idx_];
            bool escaped_newline = false;
            while (col < line.size()) {
                const char c = line[col];
                if (c == '"') {
                    ++col;
                    quoted_spans_.push_back({first_line, first_col, line_idx_, col});
                    return out;
                }
                if (c == '\\') {
                    if (col + 1U == line.size()) {
                        // Escaped line break: line continuation without inserting space/newline.
                        escaped_newline = true;
                        col = line.size();
                        break;
                    }
                    const char esc = line[col + 1U];
                    col += 2U;
                    switch (esc) {
                    case '0':
                        out.push_back('\0');
                        break;
                    case 'a':
                        out.push_back('\a');
                        break;
                    case 'b':
                        out.push_back('\b');
                        break;
                    case 't':
                    case '\t':
                        out.push_back('\t');
                        break;
                    case 'n':
                        out.push_back('\n');
                        break;
                    case 'v':
                        out.push_back('\v');
                        break;
                    case 'f':
                        out.push_back('\f');
                        break;
                    case 'r':
                        out.push_back('\r');
                        break;
                    case 'e':
                        out.push_back('\x1b');
                        break;
                    case ' ':
                        out.push_back(' ');
                        break;
                    case '"':
                        out.push_back('"');
                        break;
                    case '/':
                        out.push_back('/');
                        break;
                    case '\\':
                        out.push_back('\\');
                        break;
                    case 'N':
                        append_utf8(out, 0x85U);
                        break;
                    case '_':
                        append_utf8(out, 0xA0U);
                        break;
                    case 'L':
                        append_utf8(out, 0x2028U);
                        break;
                    case 'P':
                        append_utf8(out, 0x2029U);
                        break;
                    case 'x':
                    case 'u':
                    case 'U': {
                        const std::size_t count = (esc == 'x') ? 2U : (esc == 'u' ? 4U : 8U);
                        if (col + count > line.size()) {
                            return unexpected(std::string("incomplete Unicode escape in string"));
                        }
                        char32_t cp = 0;
                        for (std::size_t k = 0; k < count; ++k) {
                            const int hv = hex_value(line[col + k]);
                            if (hv < 0) {
                                return unexpected(std::string("invalid hex escape in string"));
                            }
                            cp = (cp << 4) | static_cast<char32_t>(hv);
                        }
                        col += count;
                        if (cp > 0x10FFFFU || (cp >= 0xD800U && cp <= 0xDFFFU)) {
                            return unexpected(std::string("invalid Unicode code point in escape"));
                        }
                        append_utf8(out, cp);
                        break;
                    }
                    default:
                        return unexpected(std::string("invalid escape sequence in string"));
                    }
                    protected_len = out.size();
                    continue;
                }
                out.push_back(c);
                ++col;
            }
            if (escaped_newline) {
                advance_in_quote();
                if (eof()) {
                    return unexpected(std::string("unterminated double-quoted string"));
                }
                const std::string_view next = lines_[line_idx_];
                col = 0;
                while (col < next.size() && is_space_or_tab(next[col])) {
                    ++col;
                }
                continue;
            }
            // Fold across unescaped newline(s); do not trim characters written by escapes.
            while (out.size() > protected_len && is_space_or_tab(out.back())) {
                out.pop_back();
            }
            std::size_t newlines = 0;
            while (true) {
                advance_in_quote();
                ++newlines;
                if (eof()) {
                    return unexpected(std::string("unterminated double-quoted string"));
                }
                const std::string_view next = lines_[line_idx_];
                col = 0;
                while (col < next.size() && is_space_or_tab(next[col])) {
                    ++col;
                }
                if (col < next.size()) {
                    break;
                }
            }
            if (newlines == 1U) {
                out.push_back(' ');
            } else {
                out.append(newlines - 1U, '\n');
            }
        }
    }

    // --- Flow collections ---------------------------------------------------------------------

    void skip_flow_ws(std::size_t& col) {
        while (!eof()) {
            const std::string_view line = lines_[line_idx_];
            while (col < line.size() && is_space_or_tab(line[col])) {
                ++col;
            }
            // A comment needs whitespace before it; any other `#` is left for the caller to refuse.
            if (col < line.size() && line[col] == '#' &&
                (col == 0U || is_space_or_tab(line[col - 1U]))) {
                col = line.size();
            }
            if (col < line.size()) {
                return;
            }
            ++line_idx_;
            col = 0;
        }
    }

    Expected<Json> parse_flow_value(std::size_t& col, std::size_t depth) {
        skip_flow_ws(col);
        if (eof()) {
            return unexpected(std::string("unexpected end of flow collection"));
        }
        const char c = lines_[line_idx_][col];
        if (auto err = forbidden_indicator_error(c)) {
            return unexpected(std::move(*err));
        }
        if (c == '[') {
            return parse_flow_sequence(col, depth);
        }
        if (c == '{') {
            return parse_flow_mapping(col, depth);
        }
        if (c == '\'') {
            auto s = parse_single_quoted(col);
            if (!s) {
                return unexpected(s.error());
            }
            return Json(std::move(*s));
        }
        if (c == '"') {
            auto s = parse_double_quoted(col);
            if (!s) {
                return unexpected(s.error());
            }
            return Json(std::move(*s));
        }
        return parse_flow_plain(col, false);
    }

    Expected<Json> parse_flow_sequence(std::size_t& col, std::size_t depth) {
        if (depth > max_frontmatter_depth) {
            return unexpected(std::string("skill frontmatter exceeds maximum nesting depth of 64"));
        }
        ++col; // consume '['
        Json arr = Json::array();
        skip_flow_ws(col);
        if (eof()) {
            return unexpected(std::string("unterminated flow sequence"));
        }
        if (lines_[line_idx_][col] == ']') {
            ++col;
            return arr;
        }
        while (true) {
            skip_flow_ws(col);
            if (eof()) {
                return unexpected(std::string("unterminated flow sequence"));
            }
            const char c = lines_[line_idx_][col];
            if (c == ']') {
                ++col;
                return arr;
            }
            if (c == ',' || c == '}') {
                return unexpected(std::string("unexpected delimiter in flow sequence"));
            }
            if (auto err = forbidden_indicator_error(c)) {
                return unexpected(std::move(*err));
            }
            // A single-pair flow mapping in a sequence (§7.4.1): `[role: editor]`.
            Expected<Json> elem = Json();
            if (c == '[' || c == '{') {
                elem = parse_flow_value(col, depth + 1U);
            } else if (is_explicit_key(lines_[line_idx_], col)) { // `[? role: editor]`
                if (depth + 1U > max_frontmatter_depth) {
                    return unexpected(
                        std::string("skill frontmatter exceeds maximum nesting depth of 64"));
                }
                Json pair_obj = Json::object();
                if (auto err = parse_flow_entry(pair_obj, col, ']', depth + 1U)) {
                    return unexpected(std::move(*err));
                }
                elem = std::move(pair_obj);
            } else {
                const bool quoted_elem = (c == '\'' || c == '"');
                const std::size_t elem_line = line_idx_;
                const std::size_t elem_col = col;
                Expected<Json> item = Json();
                if (c == '\'') {
                    auto s = parse_single_quoted(col);
                    item = s ? Expected<Json>(Json(std::move(*s))) : unexpected(s.error());
                } else if (c == '"') {
                    auto s = parse_double_quoted(col);
                    item = s ? Expected<Json>(Json(std::move(*s))) : unexpected(s.error());
                } else {
                    item = parse_flow_plain(col, true);
                }
                if (!item) {
                    return unexpected(item.error());
                }
                skip_flow_ws(col);
                if (!eof() && lines_[line_idx_][col] == ':') {
                    const std::string_view cur_line = lines_[line_idx_];
                    const bool valid_sep = quoted_elem || is_flow_value_colon(cur_line, col);
                    if (!valid_sep || line_idx_ != elem_line) { // an implicit key is on one line
                        return unexpected(std::string("invalid ':' separator in flow sequence"));
                    }
                    if (auto err = implicit_key_length_error(cur_line, elem_col, col)) {
                        return unexpected(std::move(*err));
                    }
                    if (depth + 1U > max_frontmatter_depth) {
                        return unexpected(
                            std::string("skill frontmatter exceeds maximum nesting depth of 64"));
                    }
                    if (!item->is_string()) {
                        return unexpected(
                            std::string("mapping key must be a string in skill frontmatter"));
                    }
                    std::string key_str = item->get<std::string>();
                    ++col;
                    skip_flow_ws(col);
                    if (eof()) {
                        return unexpected(std::string("unterminated flow sequence"));
                    }
                    Json mapped_val = Json(nullptr);
                    const char next_ch = lines_[line_idx_][col];
                    if (next_ch != ',' && next_ch != ']') {
                        auto parsed_val = parse_flow_value(col, depth + 2U);
                        if (!parsed_val) {
                            return unexpected(parsed_val.error());
                        }
                        mapped_val = std::move(*parsed_val);
                    }
                    Json pair_obj = Json::object();
                    pair_obj[std::move(key_str)] = std::move(mapped_val);
                    elem = std::move(pair_obj);
                } else {
                    elem = std::move(*item);
                }
            }
            if (!elem) {
                return unexpected(elem.error());
            }
            arr.push_back(std::move(*elem));
            skip_flow_ws(col);
            if (eof()) {
                return unexpected(std::string("unterminated flow sequence"));
            }
            const char sep = lines_[line_idx_][col];
            if (sep == ',') {
                ++col;
                continue;
            }
            if (sep == ']') {
                ++col;
                return arr;
            }
            return unexpected(std::string("expected ',' or ']' in flow sequence"));
        }
    }

    Expected<Json> parse_flow_mapping(std::size_t& col, std::size_t depth) {
        if (depth > max_frontmatter_depth) {
            return unexpected(std::string("skill frontmatter exceeds maximum nesting depth of 64"));
        }
        ++col; // consume '{'
        Json obj = Json::object();
        skip_flow_ws(col);
        if (eof()) {
            return unexpected(std::string("unterminated flow mapping"));
        }
        if (lines_[line_idx_][col] == '}') {
            ++col;
            return obj;
        }
        while (true) {
            skip_flow_ws(col);
            if (eof()) {
                return unexpected(std::string("unterminated flow mapping"));
            }
            const char c = lines_[line_idx_][col];
            if (c == '}') {
                ++col;
                return obj;
            }
            if (c == ',' || c == ']') {
                return unexpected(std::string("unexpected delimiter in flow mapping"));
            }
            if (auto err = parse_flow_entry(obj, col, '}', depth)) {
                return unexpected(std::move(*err));
            }
            skip_flow_ws(col);
            if (eof()) {
                return unexpected(std::string("unterminated flow mapping"));
            }
            const char sep = lines_[line_idx_][col];
            if (sep == ',') {
                ++col;
                continue;
            }
            if (sep == '}') {
                ++col;
                return obj;
            }
            return unexpected(std::string("expected ',' or '}' in flow mapping"));
        }
    }

    /// One entry (`key`, `key: value`, `? key: value`) of the flow mapping `obj`, which is also
    /// what a flow sequence's `[? key: value]` holds. It ends before a `,` or `closer`.
    std::optional<std::string> parse_flow_entry(Json& obj, std::size_t& col, char closer,
                                                std::size_t depth) {
        const auto unterminated = [] { return std::string("unterminated flow collection"); };
        if (is_explicit_key(lines_[line_idx_], col)) {
            // An explicit key is the key after the `?` and its separation.
            ++col;
            skip_flow_ws(col);
            if (eof()) {
                return unterminated();
            }
            if (is_flow_closer(lines_[line_idx_][col])) {
                return std::string("an explicit flow mapping key must be a string");
            }
        }
        const std::size_t key_line = line_idx_;
        const char c = lines_[line_idx_][col];
        if (auto err = forbidden_indicator_error(c)) {
            return err;
        }
        if (c == '[' || c == '{') {
            return std::string("non-string mapping key is not allowed in skill frontmatter");
        }
        const bool quoted_key = c == '\'' || c == '"';
        auto key = quoted_key ? parse_flow_value(col, depth) : parse_flow_plain(col, true);
        if (!key) {
            return key.error();
        }
        if (!key->is_string()) {
            return std::string("mapping key must be a string in skill frontmatter");
        }
        std::string key_str = key->get<std::string>();
        if (obj.contains(key_str)) {
            return "duplicate key '" + key_str + "' in skill frontmatter" + on_line(key_line);
        }
        skip_flow_ws(col);
        if (eof()) {
            return unterminated();
        }
        Json value = Json(nullptr);
        const char after_key = lines_[line_idx_][col];
        if (after_key == ':') {
            // After a quoted key the value may be adjacent to the `:` (JSON compatibility).
            if (!quoted_key && !is_flow_value_colon(lines_[line_idx_], col)) {
                return std::string("invalid ':' separator in flow mapping");
            }
            ++col;
            skip_flow_ws(col);
            if (eof()) {
                return unterminated();
            }
            const char next_ch = lines_[line_idx_][col];
            if (next_ch != ',' && next_ch != closer) {
                auto parsed_val = parse_flow_value(col, depth + 1U);
                if (!parsed_val) {
                    return parsed_val.error();
                }
                value = std::move(*parsed_val);
            }
        } else if (after_key != ',' && after_key != closer) {
            return std::string("expected ':' after key in flow mapping");
        }
        obj[std::move(key_str)] = std::move(value);
        return std::nullopt;
    }

    Expected<Json> parse_flow_plain(std::size_t& col, bool as_mapping_key) {
        // No flow scalar starts with `#`, or with a lone `?` or `-` (`[-]`, `[- x]`, `{x: ? y}`).
        if (!eof()) {
            const std::string_view start = lines_[line_idx_];
            if (col < start.size() && start[col] == '#') {
                return unexpected(std::string("a comment needs whitespace before it"));
            }
            if (col < start.size() && (start[col] == '|' || start[col] == '>')) {
                return unexpected(std::string("a plain YAML scalar cannot start with '|' or '>'"));
            }
            if (col < start.size() && (start[col] == '?' || start[col] == '-') &&
                (col + 1U == start.size() || is_space_or_tab(start[col + 1U]) ||
                 is_flow_closer(start[col + 1U]) || start[col + 1U] == '[' ||
                 start[col + 1U] == '{')) {
                return unexpected(std::string("a lone '?' or '-' cannot start a flow scalar"));
            }
        }
        std::string raw;
        while (!eof()) {
            const std::string_view line = lines_[line_idx_];
            const std::size_t seg_start = col;
            while (col < line.size()) {
                const char c = line[col];
                if (c == ',' || c == ']' || c == '[' || c == '{' || c == '}') {
                    break;
                }
                if (c == '#' && (col == 0U || is_space_or_tab(line[col - 1U]))) {
                    break;
                }
                if (c == ':' && is_flow_value_colon(line, col)) {
                    if (as_mapping_key) {
                        break;
                    }
                    return unexpected(std::string("unexpected ':' in flow plain scalar"));
                }
                ++col;
            }
            const std::string_view part = rtrim_spaces(line.substr(seg_start, col - seg_start));
            if (!part.empty()) {
                raw.append(part);
            }
            if (col < line.size()) {
                const char stop = line[col];
                if (stop == ',' || stop == ']' || stop == '}' || stop == ':' || stop == '[' ||
                    stop == '{') {
                    break;
                }
                // Hit `#comment` -> ends the plain scalar on this line.
                break;
            }
            // Reached end of line inside flow plain scalar: peek next non-empty line.
            const std::size_t saved_line = line_idx_;
            std::size_t newlines = 0;
            bool continued = false;
            while (true) {
                ++line_idx_;
                ++newlines;
                if (eof()) {
                    line_idx_ = saved_line;
                    col = line.size();
                    break;
                }
                const std::string_view next = lines_[line_idx_];
                std::size_t next_col = 0;
                while (next_col < next.size() && is_space_or_tab(next[next_col])) {
                    ++next_col;
                }
                if (next_col == next.size()) {
                    continue;
                }
                const char nc = next[next_col];
                if (nc == ',' || nc == ']' || nc == '}' || nc == '#' || nc == '[' || nc == '{' ||
                    is_flow_value_colon(next, next_col)) {
                    col = next_col;
                    break;
                }
                col = next_col;
                continued = true;
                break;
            }
            if (!continued) {
                break;
            }
            if (newlines == 1U) {
                raw.push_back(' ');
            } else {
                raw.append(newlines - 1U, '\n');
            }
        }
        return resolve_plain_scalar(raw);
    }

    // --- Block scalars (`|` and `>`) ----------------------------------------------------------

    Expected<Json> parse_block_scalar(std::size_t parent_indent, std::size_t col) {
        const std::string_view header_line = lines_[line_idx_];
        const bool folded = (header_line[col] == '>');
        ++col;
        BlockChomp chomp = BlockChomp::clip;
        bool saw_chomp = false;
        std::size_t explicit_indent = 0;
        while (col < header_line.size()) {
            const char c = header_line[col];
            if (c == '-' || c == '+') {
                if (saw_chomp) {
                    return unexpected(std::string("duplicate chomping indicator in block scalar"));
                }
                saw_chomp = true;
                chomp = (c == '-') ? BlockChomp::strip : BlockChomp::keep;
                ++col;
            } else if (c >= '1' && c <= '9') {
                if (explicit_indent != 0U) {
                    return unexpected(
                        std::string("duplicate indentation indicator in block scalar"));
                }
                explicit_indent = static_cast<std::size_t>(c - '0');
                ++col;
            } else if (is_space_or_tab(c)) {
                break;
            } else {
                return unexpected(std::string("invalid block scalar header"));
            }
        }
        if (auto err = expect_line_end(col)) {
            return unexpected(std::move(*err));
        }
        ++line_idx_;

        std::size_t block_indent = 0;
        if (explicit_indent > 0U) {
            block_indent = parent_indent + explicit_indent;
        } else {
            // Auto-detect from first non-space content line.
            std::size_t max_blank_spaces = 0;
            std::size_t scan = line_idx_;
            while (scan < lines_.size()) {
                const std::string_view ln = lines_[scan];
                std::size_t sp = 0;
                while (sp < ln.size() && ln[sp] == ' ') {
                    ++sp;
                }
                if (sp == ln.size()) {
                    max_blank_spaces = (std::max)(max_blank_spaces, sp);
                    ++scan;
                    continue;
                }
                if (sp <= parent_indent) {
                    break;
                }
                block_indent = sp;
                break;
            }
            if (block_indent > 0U && max_blank_spaces > block_indent) {
                return unexpected(
                    std::string("leading blank line exceeds block scalar indentation"));
            }
        }

        std::vector<std::string_view> content_lines;
        while (!eof()) {
            const std::string_view ln = lines_[line_idx_];
            std::size_t sp = 0;
            while (sp < ln.size() && ln[sp] == ' ') {
                ++sp;
            }
            if (sp == ln.size()) {
                if (block_indent > 0U && sp > block_indent) {
                    content_lines.push_back(ln.substr(block_indent));
                } else {
                    content_lines.emplace_back();
                }
                ++line_idx_;
                continue;
            }
            if (block_indent == 0U || sp < block_indent) {
                // A tab before a block scalar's indentation stands in for it, on any line.
                if (ln[sp] == '\t') {
                    return unexpected(std::string("tabs are not allowed for indentation in YAML"));
                }
                break;
            }
            content_lines.push_back(ln.substr(block_indent));
            ++line_idx_;
        }

        return Json(join_block_scalar(content_lines, folded, chomp));
    }

    // --- Block plain scalar (may continue on more-indented lines) -----------------------------

    Expected<Json> parse_block_plain(std::size_t min_continuation_indent, std::size_t col) {
        const std::string_view first = lines_[line_idx_];
        if (col < first.size() && is_flow_closer(first[col])) {
            return unexpected(std::string("a plain YAML scalar cannot start with ',', ']' or '}'"));
        }
        // Before whitespace, `-`, `?` and `:` are indicators, not a scalar's start (`a: - x`).
        if (col < first.size() && (first[col] == '-' || first[col] == '?' || first[col] == ':') &&
            (col + 1U == first.size() || is_space_or_tab(first[col + 1U]))) {
            return unexpected(std::string("a YAML indicator cannot start a plain scalar here"));
        }
        if (find_block_mapping_colon(first, col)) {
            return unexpected(std::string("unexpected ':' in plain YAML scalar"));
        }
        const std::string_view tail = first.substr(col);
        bool had_comment = false;
        std::string_view first_part = rtrim_spaces(tail);
        for (std::size_t i = 0; i < tail.size(); ++i) {
            if (tail[i] == '#' && (i == 0U || is_space_or_tab(tail[i - 1U]))) {
                first_part = rtrim_spaces(tail.substr(0, i));
                had_comment = true;
                break;
            }
        }
        std::string raw(first_part);
        ++line_idx_;
        if (had_comment) {
            return resolve_plain_scalar(raw);
        }
        while (!eof()) {
            std::size_t scan = line_idx_;
            std::size_t blank_count = 0;
            while (scan < lines_.size() &&
                   lines_[scan].find_first_not_of(" \t") == std::string_view::npos) {
                ++blank_count;
                ++scan;
            }
            if (scan >= lines_.size() || is_blank_or_comment(lines_[scan])) {
                break;
            }
            // Tabs may follow a continuation's spaces; a `- ` on it is text, not an entry.
            const auto indented = indented_line(
                lines_[scan], min_continuation_indent > 0U ? min_continuation_indent - 1U : 0U);
            if (!indented) {
                return unexpected(indented.error());
            }
            if (indented->indent < min_continuation_indent) {
                break;
            }
            const std::string_view cont = lines_[scan];
            if (find_block_mapping_colon(cont, indented->content)) {
                break;
            }
            const std::string_view cont_tail = cont.substr(indented->content);
            bool cont_comment = false;
            std::string_view text = rtrim_spaces(cont_tail);
            for (std::size_t i = 0; i < cont_tail.size(); ++i) {
                if (cont_tail[i] == '#' && (i == 0U || is_space_or_tab(cont_tail[i - 1U]))) {
                    text = rtrim_spaces(cont_tail.substr(0, i));
                    cont_comment = true;
                    break;
                }
            }
            if (text.empty()) {
                break;
            }
            if (blank_count == 0U) {
                raw.push_back(' ');
            } else {
                raw.append(blank_count, '\n');
            }
            raw.append(text);
            line_idx_ = scan + 1U;
            if (cont_comment) {
                break;
            }
        }
        return resolve_plain_scalar(raw);
    }

    // --- Block mapping / sequence / node ------------------------------------------------------

    /// The flow collection at `col`, in the block indented `parent_indent`, to its line's end.
    Expected<Json> parse_flow_node(std::size_t col, std::size_t parent_indent, std::size_t depth) {
        const std::size_t first_line = line_idx_;
        auto val = parse_flow_value(col, depth);
        if (!val) {
            return val;
        }
        if (auto err = continuation_indent_error(lines_, quoted_lines_, first_line, line_idx_,
                                                 col - 1U, parent_indent)) {
            return unexpected(std::move(*err));
        }
        return end_node(std::move(*val), col);
    }

    /// The quoted scalar at `col`, which moves past it, in the block indented `parent_indent`.
    Expected<std::string> parse_quoted_node(std::size_t& col, std::size_t parent_indent) {
        const std::size_t first_line = line_idx_;
        auto quoted =
            lines_[line_idx_][col] == '"' ? parse_double_quoted(col) : parse_single_quoted(col);
        if (!quoted) {
            return quoted;
        }
        if (auto err = continuation_indent_error(lines_, quoted_lines_, first_line, line_idx_,
                                                 std::nullopt, parent_indent)) {
            return unexpected(std::move(*err));
        }
        return quoted;
    }

    Expected<Json> end_node(Json value, std::size_t col) {
        if (auto err = expect_line_end(col)) {
            return unexpected(std::move(*err));
        }
        ++line_idx_;
        return value;
    }

    /// Whether the `:` of a block mapping entry follows `col`, the end of a quoted scalar.
    [[nodiscard]] bool at_key_colon(std::size_t col) const {
        const std::string_view line = lines_[line_idx_];
        while (col < line.size() && is_space_or_tab(line[col])) {
            ++col;
        }
        return is_colon_separator(line, col);
    }

    Expected<Json> parse_inline_value(std::size_t parent_indent, std::size_t col,
                                      std::size_t depth) {
        const std::string_view line = lines_[line_idx_];
        while (col < line.size() && is_space_or_tab(line[col])) {
            ++col;
        }
        if (col >= line.size() || line[col] == '#') {
            ++line_idx_;
            skip_blank_and_comments();
            if (eof()) {
                return Json(nullptr);
            }
            const auto next = indented_line(lines_[line_idx_], parent_indent);
            if (!next) {
                return unexpected(next.error());
            }
            if (next->indent < parent_indent) {
                return Json(nullptr);
            }
            if (next->indent == parent_indent) {
                if (is_sequence_dash(lines_[line_idx_], next->indent)) {
                    return parse_block_sequence(next->indent, depth);
                }
                return Json(nullptr);
            }
            return parse_block_node(next->indent, next->content, parent_indent, depth);
        }
        const char c = line[col];
        if (auto err = forbidden_indicator_error(c)) {
            return unexpected(std::move(*err));
        }
        if (c == '|' || c == '>') {
            return parse_block_scalar(parent_indent, col);
        }
        if (c == '[' || c == '{') {
            return parse_flow_node(col, parent_indent, depth);
        }
        if (c == '"' || c == '\'') {
            auto quoted = parse_quoted_node(col, parent_indent);
            if (!quoted) {
                return unexpected(quoted.error());
            }
            return end_node(Json(std::move(*quoted)), col);
        }
        return parse_block_plain(parent_indent + 1U, col);
    }

    /// The node on its own line under `parent_indent`, indented `indent`, content at `col` (past
    /// `indent` after tabs, which no block mapping or sequence indicator may follow).
    Expected<Json> parse_block_node(std::size_t indent, std::size_t col, std::size_t parent_indent,
                                    std::size_t depth) {
        const std::string_view line = lines_[line_idx_];
        const bool tab_separated = col != indent;
        const auto tab_before_block = [] {
            return unexpected(std::string("tabs are not allowed for indentation in YAML"));
        };
        if (auto err = forbidden_indicator_error(line[col])) {
            return unexpected(std::move(*err));
        }
        if (is_sequence_dash(line, col)) {
            if (tab_separated) {
                return tab_before_block();
            }
            return parse_block_sequence(indent, depth);
        }
        if (line[col] == '[' || line[col] == '{') {
            return parse_flow_node(col, parent_indent, depth);
        }
        if (line[col] == '|' || line[col] == '>') {
            // Its indentation counts from the node it belongs to, not from the header's own line.
            return parse_block_scalar(parent_indent, col);
        }
        if (line[col] == '"' || line[col] == '\'') {
            // Could be a quoted mapping key (`"k": v`) or a standalone quoted scalar.
            const std::size_t saved_line = line_idx_;
            std::size_t end = col;
            auto quoted = parse_quoted_node(end, parent_indent);
            if (!quoted) {
                return unexpected(quoted.error());
            }
            if (at_key_colon(end)) {
                if (tab_separated) {
                    return tab_before_block();
                }
                line_idx_ = saved_line;
                return parse_block_mapping(indent, depth);
            }
            return end_node(Json(std::move(*quoted)), end);
        }
        if (is_explicit_key(line, col) || find_block_mapping_colon(line, col)) {
            if (tab_separated) {
                return tab_before_block();
            }
            return parse_block_mapping(indent, depth);
        }
        // A plain scalar continues on lines indented past the node it belongs to.
        return parse_block_plain(parent_indent + 1U, col);
    }

    Expected<Json> parse_block_sequence(std::size_t seq_indent, std::size_t depth) {
        if (depth > max_frontmatter_depth) {
            return unexpected(std::string("skill frontmatter exceeds maximum nesting depth of 64"));
        }
        Json arr = Json::array();
        while (true) {
            skip_blank_and_comments();
            if (eof()) {
                break;
            }
            const auto indent = line_indent(lines_[line_idx_]);
            if (!indent) {
                return unexpected(indent.error());
            }
            if (*indent < seq_indent) {
                break;
            }
            if (*indent > seq_indent) {
                return unexpected(std::string("unexpected indentation in YAML sequence"));
            }
            if (!is_sequence_dash(lines_[line_idx_], seq_indent)) {
                break;
            }
            auto elem = parse_sequence_item(seq_indent, depth);
            if (!elem) {
                return unexpected(elem.error());
            }
            arr.push_back(std::move(*elem));
        }
        return arr;
    }

    /// What follows the indicator at `seq_indent`: a sequence entry's `-`, or the `:` of an
    /// explicit key's value, which may also be a compact collection (`: - x`, `: k: v`).
    Expected<Json> parse_sequence_item(std::size_t seq_indent, std::size_t depth) {
        const std::string_view line = lines_[line_idx_];
        std::size_t col = seq_indent + 1U;
        while (col < line.size() && is_space_or_tab(line[col])) {
            ++col;
        }
        if (col >= line.size() || line[col] == '#') {
            ++line_idx_;
            skip_blank_and_comments();
            if (eof()) {
                return Json(nullptr);
            }
            const auto next = indented_line(lines_[line_idx_], seq_indent);
            if (!next) {
                return unexpected(next.error());
            }
            if (next->indent <= seq_indent) {
                return Json(nullptr);
            }
            return parse_block_node(next->indent, next->content, seq_indent, depth + 1U);
        }
        const char c = line[col];
        if (auto err = forbidden_indicator_error(c)) {
            return unexpected(std::move(*err));
        }
        // A compact collection's indentation is spaces (Y79Y). The references differ on `-<TAB>k:
        // v`, which stays accepted.
        const bool tab = line.substr(seq_indent, col - seq_indent).find('\t') != line.npos;
        const auto compact_mapping = [&]() -> Expected<Json> {
            if (tab && line[seq_indent] == ':') {
                return unexpected(std::string("tabs are not allowed for indentation in YAML"));
            }
            return parse_compact_mapping(col, depth + 1U);
        };
        if (is_sequence_dash(line, col)) {
            // Compact nested sequence: `- - item`
            if (tab) {
                return unexpected(std::string("tabs are not allowed for indentation in YAML"));
            }
            if (depth + 1U > max_frontmatter_depth) {
                return unexpected(
                    std::string("skill frontmatter exceeds maximum nesting depth of 64"));
            }
            Json nested = Json::array();
            auto first_elem = parse_sequence_item(col, depth + 1U);
            if (!first_elem) {
                return unexpected(first_elem.error());
            }
            nested.push_back(std::move(*first_elem));
            while (true) {
                skip_blank_and_comments();
                if (eof()) {
                    break;
                }
                const auto ni = line_indent(lines_[line_idx_]);
                if (!ni) {
                    return unexpected(ni.error());
                }
                if (*ni < col) {
                    break;
                }
                if (*ni > col) {
                    return unexpected(std::string("unexpected indentation in nested sequence"));
                }
                if (!is_sequence_dash(lines_[line_idx_], col)) {
                    break;
                }
                auto next_elem = parse_sequence_item(col, depth + 1U);
                if (!next_elem) {
                    return unexpected(next_elem.error());
                }
                nested.push_back(std::move(*next_elem));
            }
            return nested;
        }
        if (c == '|' || c == '>') {
            return parse_block_scalar(seq_indent, col);
        }
        if (c == '[' || c == '{') {
            return parse_flow_node(col, seq_indent, depth + 1U);
        }
        if (c == '"' || c == '\'') {
            const std::size_t saved_line = line_idx_;
            std::size_t end_col = col;
            auto quoted = parse_quoted_node(end_col, seq_indent);
            if (!quoted) {
                return unexpected(quoted.error());
            }
            if (at_key_colon(end_col)) {
                line_idx_ = saved_line;
                return compact_mapping();
            }
            return end_node(Json(std::move(*quoted)), end_col);
        }
        if (is_explicit_key(line, col) || find_block_mapping_colon(line, col)) {
            return compact_mapping();
        }
        return parse_block_plain(seq_indent + 1U, col);
    }

    Expected<Json> parse_compact_mapping(std::size_t map_indent, std::size_t depth) {
        if (depth > max_frontmatter_depth) {
            return unexpected(std::string("skill frontmatter exceeds maximum nesting depth of 64"));
        }
        Json obj = Json::object();
        // First entry starts at `map_indent` on the current line (after `- `).
        if (auto err = parse_mapping_entry(obj, map_indent, map_indent, depth)) {
            return unexpected(std::move(*err));
        }
        return continue_block_mapping(std::move(obj), map_indent, depth);
    }

    Expected<Json> parse_block_mapping(std::size_t map_indent, std::size_t depth) {
        if (depth > max_frontmatter_depth) {
            return unexpected(std::string("skill frontmatter exceeds maximum nesting depth of 64"));
        }
        return continue_block_mapping(Json::object(), map_indent, depth);
    }

    Expected<Json> continue_block_mapping(Json obj, std::size_t map_indent, std::size_t depth) {
        while (true) {
            skip_blank_and_comments();
            if (eof()) {
                break;
            }
            const auto indent = line_indent(lines_[line_idx_]);
            if (!indent) {
                return unexpected(indent.error());
            }
            if (*indent < map_indent) {
                break;
            }
            if (*indent > map_indent) {
                return unexpected(std::string("unexpected indentation in YAML mapping"));
            }
            if (is_sequence_dash(lines_[line_idx_], map_indent)) {
                return unexpected(std::string("unexpected sequence item inside YAML mapping"));
            }
            if (auto err = parse_mapping_entry(obj, map_indent, map_indent, depth)) {
                return unexpected(std::move(*err));
            }
        }
        return obj;
    }

    std::optional<std::string> parse_mapping_entry(Json& obj, std::size_t map_indent,
                                                   std::size_t key_col, std::size_t depth) {
        const std::string_view line = lines_[line_idx_];
        const std::size_t key_line = line_idx_;
        const char first = line[key_col];
        if (auto err = forbidden_indicator_error(first)) {
            return err;
        }
        if (first == '[' || first == '{') {
            return std::string("non-string mapping key is not allowed in skill frontmatter");
        }
        if (first == '|' || first == '>') {
            return std::string("a plain YAML scalar cannot start with '|' or '>'");
        }
        if (is_explicit_key(line, key_col)) {
            // Explicit YAML block mapping key (`? <key>` followed optionally by `: <value>`).
            // Only string keys are permitted by S2; non-string keys (collections, numbers, etc.)
            // are rejected.
            // The key is on the `?` line, or else on the next line with content.
            std::size_t explicit_key_line = key_line;
            const std::size_t after_mark = line.find_first_not_of(" \t", key_col + 1U);
            if (after_mark == std::string_view::npos || line[after_mark] == '#') {
                explicit_key_line = key_line + 1U;
                while (explicit_key_line < lines_.size() &&
                       is_blank_or_comment(lines_[explicit_key_line])) {
                    ++explicit_key_line;
                }
            }
            auto key_val = parse_inline_value(map_indent, key_col + 1U, depth + 1U);
            if (!key_val) {
                return key_val.error();
            }
            if (!key_val->is_string()) {
                return std::string("mapping key must be a string in skill frontmatter");
            }
            std::string explicit_key_str = key_val->get<std::string>();
            if (obj.contains(explicit_key_str)) {
                return "duplicate key '" + explicit_key_str + "' in skill frontmatter" +
                       on_line(explicit_key_line);
            }
            skip_blank_and_comments();
            Json explicit_val = Json(nullptr);
            if (!eof()) {
                const auto val_indent = line_indent(lines_[line_idx_]);
                if (!val_indent) {
                    return val_indent.error();
                }
                if (*val_indent == map_indent &&
                    is_colon_separator(lines_[line_idx_], map_indent)) {
                    // On its own line the value may be a sequence at the mapping's indentation.
                    const bool own_line =
                        is_blank_or_comment(lines_[line_idx_].substr(map_indent + 1U));
                    auto parsed_val =
                        own_line ? parse_inline_value(map_indent, map_indent + 1U, depth + 1U)
                                 : parse_sequence_item(map_indent, depth);
                    if (!parsed_val) {
                        return parsed_val.error();
                    }
                    explicit_val = std::move(*parsed_val);
                }
            }
            obj[std::move(explicit_key_str)] = std::move(explicit_val);
            return std::nullopt;
        }

        std::string key_str;
        std::size_t after_colon = 0;
        if (first == '"' || first == '\'') {
            std::size_t col = key_col;
            auto quoted = (first == '"') ? parse_double_quoted(col) : parse_single_quoted(col);
            if (!quoted) {
                return quoted.error();
            }
            if (line_idx_ != key_line) {
                return std::string("a mapping key without '?' must be on one line");
            }
            while (col < line.size() && is_space_or_tab(line[col])) {
                ++col;
            }
            if (!is_colon_separator(line, col)) {
                return std::string("expected ':' after mapping key");
            }
            key_str = std::move(*quoted);
            after_colon = col + 1U;
        } else {
            const auto colon = find_block_mapping_colon(line, key_col);
            if (!colon) {
                return std::string("expected ':' in YAML mapping entry");
            }
            const std::string_view raw_key = trim_spaces(line.substr(key_col, *colon - key_col));
            if (raw_key.empty()) {
                return std::string("empty mapping key is not allowed in skill frontmatter");
            }
            if (is_flow_closer(raw_key.front())) {
                return std::string("a plain YAML scalar cannot start with ',', ']' or '}'");
            }
            auto resolved = resolve_plain_scalar(raw_key);
            if (!resolved) {
                return resolved.error();
            }
            if (!resolved->is_string()) {
                return std::string("mapping key must be a string in skill frontmatter");
            }
            key_str = resolved->get<std::string>();
            after_colon = *colon + 1U;
        }

        if (auto err = implicit_key_length_error(line, key_col, after_colon - 1U)) {
            return err;
        }
        if (obj.contains(key_str)) {
            return "duplicate key '" + key_str + "' in skill frontmatter" + on_line(key_line);
        }
        auto value = parse_inline_value(map_indent, after_colon, depth + 1U);
        if (!value) {
            return value.error();
        }
        obj[std::move(key_str)] = std::move(*value);
        return std::nullopt;
    }
};

} // namespace

Expected<Json> parse_skill_frontmatter(std::string_view content) {
    if (content.size() > max_frontmatter_bytes) {
        return unexpected(std::string("SKILL.md exceeds maximum skill size of 16 MiB"));
    }
    if (!afd::detail::is_valid_utf8(content)) {
        return unexpected(std::string("SKILL.md is not valid UTF-8"));
    }

    // Opening fence: line must be `---` terminated by `\n` or `\r\n`.
    std::size_t pos = 0;
    if (content.starts_with("---\n")) {
        pos = 4U;
    } else if (content.starts_with("---\r\n")) {
        pos = 5U;
    } else {
        return unexpected(std::string("SKILL.md must begin with a '---' frontmatter fence"));
    }

    // Split frontmatter lines strictly on `\n` (allowing `\r\n` only, refusing bare `\r`).
    std::vector<std::string_view> lines;
    bool found_closing = false;
    bool document_started = false; // at a `--- ` line or the first content
    bool content_seen = false;     // after the document's first content
    bool document_ended = false;   // after a `...` line
    bool directive_seen = false;   // a `%` directive line before the document
    frontmatter_scalar::Directives directives;
    while (pos <= content.size()) {
        const std::size_t nl = content.find('\n', pos);
        const bool has_nl = (nl != std::string_view::npos);
        std::string_view line = has_nl ? content.substr(pos, nl - pos) : content.substr(pos);
        if (has_nl && !line.empty() && line.back() == '\r') {
            line.remove_suffix(1U);
        }
        if (line.find('\r') != std::string_view::npos) {
            return unexpected(
                std::string("bare carriage return is not allowed in SKILL.md frontmatter"));
        }
        if (line == "---") {
            found_closing = true;
            break;
        }
        // A byte order mark may start the YAML, or a line before or after its document.
        // One between a `--- ` line and the first content is inside the document, so refused.
        if (line.starts_with("\xEF\xBB\xBF")) {
            if ((!document_started && !directive_seen) || document_ended) {
                line.remove_prefix(3U);
            } else if (!content_seen) {
                return unexpected(
                    std::string("a byte order mark is not allowed inside a YAML document"));
            }
        }
        // Any other mark on a line outside the document is refused at the loop's end.
        const bool line_has_mark = line.find("\xEF\xBB\xBF") != std::string_view::npos;
        // A `%` at a line's start before the document is a directive (`%YAML 1.2`, `%TAG ...`),
        // which needs a `--- ` line after it. Within the document the parser reads the line.
        if (!document_started && !document_ended && line.starts_with('%')) {
            if (auto error = frontmatter_scalar::directive_error(line, directives)) {
                return unexpected(std::move(*error));
            }
            directive_seen = true;
            line = std::string_view(); // kept as a blank line, so line numbers hold
        } else if (directive_seen && !document_started && !is_blank_or_comment(line) &&
                   !(line.starts_with("---") && (line.size() == 3U || is_space_or_tab(line[3U])))) {
            return unexpected(
                std::string("a YAML directive must be followed by a '--- ' start marker"));
        }
        // Only a line's start can hold a document marker, wherever the line is.
        if (line.starts_with("---") && (line.size() == 3U || is_space_or_tab(line[3U]))) {
            // One may start the document, with a comment or a flow mapping after it.
            const std::string_view rest = line.substr(3U);
            if (document_started || document_ended ||
                (!is_blank_or_comment(rest) && trim_spaces(rest).front() != '{')) {
                return unexpected(std::string("SKILL.md frontmatter must be one YAML document"));
            }
            document_started = true;
            line = rest;
        }
        if (line.starts_with("...") && (line.size() == 3U || is_space_or_tab(line[3U]))) {
            if (!is_blank_or_comment(line.substr(3U))) {
                return unexpected(std::string("unexpected content after YAML document end marker"));
            }
            document_ended = true;
        } else if (!document_ended) {
            content_seen = content_seen || !is_blank_or_comment(line);
            document_started = document_started || content_seen;
            lines.push_back(line);
        } else if (!is_blank_or_comment(line)) {
            return unexpected(std::string("SKILL.md frontmatter must be one YAML document"));
        }
        if (line_has_mark && (!document_started || document_ended)) {
            return unexpected(std::string(frontmatter_scalar::byte_order_mark_message));
        }
        if (!has_nl) {
            break;
        }
        pos = nl + 1U;
    }

    if (!found_closing) {
        return unexpected(std::string("SKILL.md frontmatter is missing a closing '---' fence"));
    }
    if (directive_seen && !document_started) {
        return unexpected(
            std::string("a YAML directive must be followed by a '--- ' start marker"));
    }

    FrontmatterParser parser(std::move(lines));
    return parser.parse_document();
}

} // namespace afd::inline v0_3::mcp::surface
