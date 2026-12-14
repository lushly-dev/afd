// The YAML 1.2 Core Schema scalar resolver and the character helpers it shares with the skill
// frontmatter parser in frontmatter.cpp (spec/mcp-resources.md, S2).
#include "mcp_stdio/frontmatter_scalar.hpp"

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

namespace afd::inline v0_3::mcp::surface::frontmatter_scalar {

bool is_flow_closer(char c) noexcept {
    return c == ',' || c == ']' || c == '}';
}

bool is_space_or_tab(char c) noexcept {
    return c == ' ' || c == '\t';
}

bool is_digit(char c) noexcept {
    return c >= '0' && c <= '9';
}

bool is_octal_digit(char c) noexcept {
    return c >= '0' && c <= '7';
}

int hex_value(char c) noexcept {
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    return -1;
}

std::string_view trim_spaces(std::string_view text) noexcept {
    while (!text.empty() && is_space_or_tab(text.front())) {
        text.remove_prefix(1U);
    }
    while (!text.empty() && is_space_or_tab(text.back())) {
        text.remove_suffix(1U);
    }
    return text;
}

std::optional<std::string> forbidden_indicator_error(char c) {
    if (c == '!') {
        return std::string("YAML tags are not allowed in skill frontmatter");
    }
    if (c == '&') {
        return std::string("YAML anchors are not allowed in skill frontmatter");
    }
    if (c == '*') {
        return std::string("YAML aliases are not allowed in skill frontmatter");
    }
    if (c == '%') {
        return std::string("YAML directives are not allowed in skill frontmatter");
    }
    if (c == '@' || c == '`') {
        return std::string("reserved YAML indicator character in skill frontmatter");
    }
    return std::nullopt;
}

/// Resolves a trimmed plain (unquoted) scalar using the YAML 1.2 Core Schema (section 10.3.2).
Expected<Json> resolve_plain_scalar(std::string_view raw) {
    const std::string_view s = trim_spaces(raw);
    if (s.empty() || s == "~" || s == "null" || s == "Null" || s == "NULL") {
        return Json(nullptr);
    }
    if (auto err = forbidden_indicator_error(s.front())) {
        return unexpected(std::move(*err));
    }
    if (s == "true" || s == "True" || s == "TRUE") {
        return Json(true);
    }
    if (s == "false" || s == "False" || s == "FALSE") {
        return Json(false);
    }
    // YAML 1.2 Core non-finite floats must be refused (S2 requires finite numbers).
    if (s == ".inf" || s == ".Inf" || s == ".INF" || s == "+.inf" || s == "+.Inf" || s == "+.INF" ||
        s == "-.inf" || s == "-.Inf" || s == "-.INF" || s == ".nan" || s == ".NaN" || s == ".NAN") {
        return unexpected(std::string("non-finite numbers are not allowed in skill frontmatter"));
    }

    // Octal integer: 0o[0-7]+
    if (s.size() > 2U && s[0] == '0' && s[1] == 'o') {
        bool all_octal = true;
        for (std::size_t i = 2U; i < s.size(); ++i) {
            if (!is_octal_digit(s[i])) {
                all_octal = false;
                break;
            }
        }
        if (all_octal) {
            std::uint64_t uval = 0;
            bool overflow = false;
            for (std::size_t i = 2U; i < s.size(); ++i) {
                const auto digit = static_cast<std::uint64_t>(s[i] - '0');
                if (uval > ((std::numeric_limits<std::uint64_t>::max)() - digit) / 8U) {
                    overflow = true;
                    break;
                }
                uval = uval * 8U + digit;
            }
            if (!overflow) {
                return Json(uval);
            }
            double dval = 0.0;
            for (std::size_t i = 2U; i < s.size(); ++i) {
                dval = dval * 8.0 + static_cast<double>(s[i] - '0');
            }
            if (!std::isfinite(dval)) {
                return unexpected(
                    std::string("integer overflows finite number range in skill frontmatter"));
            }
            return Json(dval);
        }
    }

    // Hexadecimal integer: 0x[0-9a-fA-F]+
    if (s.size() > 2U && s[0] == '0' && s[1] == 'x') {
        bool all_hex = true;
        for (std::size_t i = 2U; i < s.size(); ++i) {
            if (hex_value(s[i]) < 0) {
                all_hex = false;
                break;
            }
        }
        if (all_hex) {
            std::uint64_t uval = 0;
            bool overflow = false;
            for (std::size_t i = 2U; i < s.size(); ++i) {
                const auto digit = static_cast<std::uint64_t>(hex_value(s[i]));
                if (uval > ((std::numeric_limits<std::uint64_t>::max)() - digit) / 16U) {
                    overflow = true;
                    break;
                }
                uval = uval * 16U + digit;
            }
            if (!overflow) {
                return Json(uval);
            }
            double dval = 0.0;
            for (std::size_t i = 2U; i < s.size(); ++i) {
                dval = dval * 16.0 + static_cast<double>(hex_value(s[i]));
            }
            if (!std::isfinite(dval)) {
                return unexpected(
                    std::string("integer overflows finite number range in skill frontmatter"));
            }
            return Json(dval);
        }
    }

    // Decimal integer: [-+]?[0-9]+
    {
        std::size_t idx = 0;
        const bool negative = (s[0] == '-');
        if (s[0] == '+' || s[0] == '-') {
            idx = 1U;
        }
        if (idx < s.size()) {
            bool all_digits = true;
            for (std::size_t i = idx; i < s.size(); ++i) {
                if (!is_digit(s[i])) {
                    all_digits = false;
                    break;
                }
            }
            if (all_digits) {
                const std::string_view digits = s.substr(idx);
                if (negative) {
                    std::int64_t ival = 0;
                    const auto res = std::from_chars(s.data(), s.data() + s.size(), ival);
                    if (res.ec == std::errc{} && res.ptr == s.data() + s.size()) {
                        return Json(ival);
                    }
                } else {
                    std::uint64_t uval = 0;
                    const auto res =
                        std::from_chars(digits.data(), digits.data() + digits.size(), uval);
                    if (res.ec == std::errc{} && res.ptr == digits.data() + digits.size()) {
                        if (uval <= static_cast<std::uint64_t>(
                                        (std::numeric_limits<std::int64_t>::max)())) {
                            return Json(static_cast<std::int64_t>(uval));
                        }
                        return Json(uval);
                    }
                }
                // Overflowed 64-bit integer: normalize for JSON float parsing and verify finite.
                std::size_t nz = 0;
                while (nz + 1U < digits.size() && digits[nz] == '0') {
                    ++nz;
                }
                std::string norm;
                if (negative) {
                    norm.push_back('-');
                }
                norm.append(digits.substr(nz));
                norm.append(".0");
                Json parsed = Json::parse(norm, nullptr, false);
                if (parsed.is_discarded() || !parsed.is_number() ||
                    (parsed.is_number_float() && !std::isfinite(parsed.get<double>()))) {
                    return unexpected(
                        std::string("integer overflows finite number range in skill frontmatter"));
                }
                return parsed;
            }
        }
    }

    // Decimal float: [-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?
    // Must contain '.' or 'e'/'E' (pure digits were handled above).
    {
        std::size_t i = 0;
        const bool negative = (s[0] == '-');
        if (s[0] == '+' || s[0] == '-') {
            ++i;
        }
        const std::size_t int_start = i;
        while (i < s.size() && is_digit(s[i])) {
            ++i;
        }
        const std::size_t int_end = i;
        bool has_dot = false;
        std::size_t frac_start = i;
        std::size_t frac_end = i;
        if (i < s.size() && s[i] == '.') {
            has_dot = true;
            ++i;
            frac_start = i;
            while (i < s.size() && is_digit(s[i])) {
                ++i;
            }
            frac_end = i;
        }
        const bool has_int = int_end > int_start;
        const bool has_frac = frac_end > frac_start;
        if (has_int || (has_dot && has_frac)) {
            bool has_exp = false;
            std::size_t exp_start = i;
            bool exp_ok = true;
            if (i < s.size() && (s[i] == 'e' || s[i] == 'E')) {
                has_exp = true;
                ++i;
                if (i < s.size() && (s[i] == '+' || s[i] == '-')) {
                    ++i;
                }
                const std::size_t exp_digits = i;
                while (i < s.size() && is_digit(s[i])) {
                    ++i;
                }
                exp_ok = (i > exp_digits);
            }
            if (exp_ok && i == s.size() && (has_dot || has_exp)) {
                std::string norm;
                if (negative) {
                    norm.push_back('-');
                }
                if (has_int) {
                    std::size_t nz = int_start;
                    while (nz + 1U < int_end && s[nz] == '0') {
                        ++nz;
                    }
                    norm.append(s.substr(nz, int_end - nz));
                } else {
                    norm.push_back('0');
                }
                if (has_dot) {
                    norm.push_back('.');
                    if (has_frac) {
                        norm.append(s.substr(frac_start, frac_end - frac_start));
                    } else {
                        norm.push_back('0');
                    }
                }
                if (has_exp) {
                    norm.append(s.substr(exp_start));
                }
                Json parsed = Json::parse(norm, nullptr, false);
                if (parsed.is_discarded() || !parsed.is_number() ||
                    (parsed.is_number_float() && !std::isfinite(parsed.get<double>()))) {
                    return unexpected(std::string("non-finite float in skill frontmatter"));
                }
                return parsed;
            }
        }
    }

    return Json(std::string(s));
}

std::string_view rtrim_spaces(std::string_view text) noexcept {
    while (!text.empty() && is_space_or_tab(text.back())) {
        text.remove_suffix(1U);
    }
    return text;
}

void append_utf8(std::string& out, char32_t cp) {
    if (cp <= 0x7FU) {
        out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FFU) {
        out.push_back(static_cast<char>(0xC0U | ((cp >> 6) & 0x1FU)));
        out.push_back(static_cast<char>(0x80U | (cp & 0x3FU)));
    } else if (cp <= 0xFFFFU) {
        out.push_back(static_cast<char>(0xE0U | ((cp >> 12) & 0x0FU)));
        out.push_back(static_cast<char>(0x80U | ((cp >> 6) & 0x3FU)));
        out.push_back(static_cast<char>(0x80U | (cp & 0x3FU)));
    } else {
        out.push_back(static_cast<char>(0xF0U | ((cp >> 18) & 0x07U)));
        out.push_back(static_cast<char>(0x80U | ((cp >> 12) & 0x3FU)));
        out.push_back(static_cast<char>(0x80U | ((cp >> 6) & 0x3FU)));
        out.push_back(static_cast<char>(0x80U | (cp & 0x3FU)));
    }
}

std::string join_block_scalar(const std::vector<std::string_view>& content_lines, bool folded,
                              BlockChomp chomp) {
    // Split trailing empty lines for chomping.
    std::size_t content_end = content_lines.size();
    while (content_end > 0U && content_lines[content_end - 1U].empty()) {
        --content_end;
    }
    const std::size_t trailing_blanks = content_lines.size() - content_end;

    std::string result;
    if (content_end == 0U) {
        if (chomp == BlockChomp::keep) {
            result.append(trailing_blanks, '\n');
        }
        return result;
    }

    if (!folded) {
        for (std::size_t i = 0; i < content_end; ++i) {
            if (i > 0U) {
                result.push_back('\n');
            }
            result.append(content_lines[i]);
        }
    } else {
        const auto is_more_indented = [](std::string_view ln) noexcept {
            return !ln.empty() && is_space_or_tab(ln.front());
        };
        std::size_t i = 0;
        while (i < content_end) {
            if (content_lines[i].empty()) {
                // Leading empty lines before first text or after text.
                result.push_back('\n');
                ++i;
                continue;
            }
            result.append(content_lines[i]);
            const bool cur_more = is_more_indented(content_lines[i]);
            ++i;
            if (i >= content_end) {
                break;
            }
            std::size_t blanks = 0;
            while (i < content_end && content_lines[i].empty()) {
                ++blanks;
                ++i;
            }
            if (i >= content_end) {
                break;
            }
            const bool next_more = is_more_indented(content_lines[i]);
            if (cur_more || next_more) {
                result.append(blanks + 1U, '\n');
            } else if (blanks == 0U) {
                result.push_back(' ');
            } else {
                result.append(blanks, '\n');
            }
        }
    }

    if (chomp == BlockChomp::clip) {
        result.push_back('\n');
    } else if (chomp == BlockChomp::keep) {
        result.append(trailing_blanks + 1U, '\n');
    }
    return result;
}

bool is_blank_or_comment(std::string_view line) noexcept {
    std::size_t i = 0;
    while (i < line.size() && is_space_or_tab(line[i])) {
        ++i;
    }
    return i == line.size() || line[i] == '#';
}

std::optional<std::string> directive_error(std::string_view line, Directives& directives) {
    // The name, then its parameters, each after whitespace, up to a comment.
    std::vector<std::string_view> words;
    std::size_t i = 1U;
    while (i < line.size()) {
        const std::size_t start = i;
        while (i < line.size() && !is_space_or_tab(line[i])) {
            ++i;
        }
        words.push_back(line.substr(start, i - start));
        while (i < line.size() && is_space_or_tab(line[i])) {
            ++i;
        }
        if (i < line.size() && line[i] == '#') {
            break;
        }
    }
    const auto invalid = [&line] {
        return std::optional<std::string>("invalid YAML directive '" + std::string(line) + "'");
    };
    if (words.empty() || words.front().empty()) {
        return invalid();
    }
    if (words.front() == "YAML") {
        const std::string_view version = words.size() == 2U ? words[1] : std::string_view();
        const std::size_t dot = version.find('.');
        const auto digits = [](std::string_view text) {
            return !text.empty() && std::all_of(text.begin(), text.end(), is_digit);
        };
        if (dot == std::string_view::npos || !digits(version.substr(0, dot)) ||
            !digits(version.substr(dot + 1U))) {
            return invalid();
        }
        if (directives.yaml) {
            return std::optional<std::string>("duplicate %YAML directive");
        }
        directives.yaml = true;
    } else if (words.front() == "TAG") {
        if (words.size() != 3U) {
            return invalid();
        }
        const std::string_view handle = words[1];
        const bool named = handle.size() > 2U && handle.back() == '!' &&
                           std::all_of(handle.begin() + 1, handle.end() - 1, [](char c) {
                               // YAML 1.2's word characters, and `_`, which the other three
                               // languages accept.
                               return is_digit(c) || c == '-' || c == '_' ||
                                      (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
                           });
        if (handle.front() != '!' || !(handle == "!" || handle == "!!" || named)) {
            return invalid();
        }
        // The prefix is URI characters (section 6.8.2.2), `%` only as an escape, and starts with
        // `!` or with a character other than a flow indicator.
        const std::string_view prefix = words[2];
        if (std::string_view(",[]{}").find(prefix.front()) != std::string_view::npos) {
            return invalid();
        }
        for (std::size_t k = 0; k < prefix.size(); ++k) {
            const char c = prefix[k];
            if (c == '%') {
                if (k + 2U >= prefix.size() || hex_value(prefix[k + 1U]) < 0 ||
                    hex_value(prefix[k + 2U]) < 0) {
                    return invalid();
                }
                k += 2U;
            } else if (!is_digit(c) && !(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z') &&
                       std::string_view("-#;/?:@&=+$,_.!~*'()[]").find(c) ==
                           std::string_view::npos) {
                return invalid();
            }
        }
        auto& handles = directives.tag_handles;
        if (std::find(handles.begin(), handles.end(), handle) != handles.end()) {
            return std::optional<std::string>("duplicate %TAG directive for '" +
                                              std::string(handle) + "'");
        }
        handles.emplace_back(handle);
    }
    return std::nullopt;
}

bool is_sequence_dash(std::string_view line, std::size_t col) noexcept {
    if (col >= line.size() || line[col] != '-') {
        return false;
    }
    return col + 1U == line.size() || is_space_or_tab(line[col + 1U]);
}

bool is_explicit_key(std::string_view line, std::size_t col) noexcept {
    if (col >= line.size() || line[col] != '?') {
        return false;
    }
    return col + 1U == line.size() || is_space_or_tab(line[col + 1U]);
}

bool is_colon_separator(std::string_view text, std::size_t pos) noexcept {
    if (pos >= text.size() || text[pos] != ':') {
        return false;
    }
    return pos + 1U == text.size() || is_space_or_tab(text[pos + 1U]);
}

bool is_flow_value_colon(std::string_view line, std::size_t col) noexcept {
    return col < line.size() && line[col] == ':' &&
           (col + 1U == line.size() || is_space_or_tab(line[col + 1U]) ||
            is_flow_closer(line[col + 1U]) || line[col + 1U] == '[' || line[col + 1U] == '{');
}

/// Finds an unquoted `: ` (or `:` at end of text / before comment) in a single block line.
std::optional<std::size_t> find_block_mapping_colon(std::string_view line, std::size_t start) {
    for (std::size_t i = start; i < line.size(); ++i) {
        const char c = line[i];
        if (c == '#' && (i == start || is_space_or_tab(line[i - 1U]))) {
            return std::nullopt;
        }
        if (c == ':' && is_colon_separator(line, i)) {
            return i;
        }
    }
    return std::nullopt;
}

std::optional<std::string> implicit_key_length_error(std::string_view line, std::size_t start,
                                                     std::size_t colon) {
    std::size_t characters = 0;
    for (std::size_t i = start; i < colon; ++i) {
        if ((static_cast<unsigned char>(line[i]) & 0xC0U) != 0x80U) { // not a continuation byte
            ++characters;
        }
    }
    if (characters > 1024U) {
        return std::string("a mapping key without '?' is over 1024 characters");
    }
    return std::nullopt;
}

Expected<IndentedLine> indented_line(std::string_view line, std::size_t parent_indent) {
    std::size_t indent = 0;
    while (indent < line.size() && line[indent] == ' ') {
        ++indent;
    }
    std::size_t content = indent;
    if (content < line.size() && line[content] == '\t') {
        if (indent <= parent_indent) {
            return unexpected(std::string("tabs are not allowed for indentation in YAML"));
        }
        while (content < line.size() && is_space_or_tab(line[content])) {
            ++content;
        }
    }
    return IndentedLine{indent, content};
}

std::optional<std::string> continuation_indent_error(const std::vector<std::string_view>& lines,
                                                     const std::vector<bool>& quoted_lines,
                                                     std::size_t first_line, std::size_t last_line,
                                                     std::optional<std::size_t> closer_col,
                                                     std::size_t parent_indent) {
    for (std::size_t i = first_line + 1U; i <= last_line && i < lines.size(); ++i) {
        const std::string_view ln = lines[i];
        std::size_t sp = 0;
        while (sp < ln.size() && ln[sp] == ' ') {
            ++sp;
        }
        // Between flow tokens an empty or comment line needs no indentation; inside a quoted
        // scalar an empty line's tab still may not stand in for it, and every other line needs it.
        const bool quoted = i < quoted_lines.size() && quoted_lines[i];
        const bool empty = ln.find_first_not_of(" \t") == std::string_view::npos;
        const bool exempt =
            quoted ? (empty && (sp == ln.size() || sp > parent_indent)) : is_blank_or_comment(ln);
        // The line that closes the collection may sit at its block's own indentation.
        const bool closes =
            i == last_line && closer_col && ln.find_first_not_of(" \t") == *closer_col;
        if (!exempt && sp <= parent_indent && !(closes && sp == parent_indent)) {
            return std::string("a continuation line is not indented past its node");
        }
    }
    return std::nullopt;
}

std::string on_line(std::size_t index) {
    return " (line " + std::to_string(index + 2U) + ")";
}

std::optional<std::string> byte_order_mark_error(const std::vector<std::string_view>& lines,
                                                 const std::vector<QuotedSpan>& quoted) {
    constexpr std::string_view bom = "\xEF\xBB\xBF";
    // The spans come in document order and never overlap, though a quoted key read twice (once
    // to look for its `:`) repeats its span; the marks come in order too: one pass.
    auto span = quoted.begin();
    for (std::size_t line = 0; line < lines.size(); ++line) {
        for (std::size_t col = lines[line].find(bom); col != std::string_view::npos;
             col = lines[line].find(bom, col + bom.size())) {
            const std::pair at(line, col);
            while (span != quoted.end() && std::pair(span->end_line, span->end_col) <= at) {
                ++span;
            }
            if (span == quoted.end() || at < std::pair(span->first_line, span->first_col)) {
                return std::string(byte_order_mark_message) + on_line(line);
            }
        }
    }
    return std::nullopt;
}

} // namespace afd::inline v0_3::mcp::surface::frontmatter_scalar
