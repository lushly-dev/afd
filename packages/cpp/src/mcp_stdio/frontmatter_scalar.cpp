// The YAML 1.2 Core Schema scalar resolver and the character helpers it shares with the skill
// frontmatter parser in frontmatter.cpp (spec/mcp-resources.md, S2).
#include "mcp_stdio/frontmatter_scalar.hpp"

#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <string_view>

namespace afd::inline v0_3::mcp::surface::frontmatter_scalar {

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

} // namespace afd::inline v0_3::mcp::surface::frontmatter_scalar
