#include "mcp_stdio/uri_template.hpp"

#include <cstddef>
#include <optional>
#include <string>
#include <string_view>

#include "detail/utf8.hpp"

namespace afd {
inline namespace v0_3 {
namespace mcp::surface {
namespace uri_template_detail {

bool is_ascii_alpha(char c) noexcept {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

bool is_ascii_digit(char c) noexcept {
    return c >= '0' && c <= '9';
}

int hex_digit(char c) noexcept {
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

std::string ascii_lower(std::string_view text) {
    std::string out;
    out.reserve(text.size());
    for (const char c : text) {
        out.push_back((c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c);
    }
    return out;
}

std::optional<std::string> uri_scheme_lower(std::string_view uri) {
    const std::size_t colon = uri.find(':');
    if (colon == std::string_view::npos || colon == 0U || !is_ascii_alpha(uri[0])) {
        return std::nullopt;
    }
    for (std::size_t i = 1U; i < colon; ++i) {
        const char c = uri[i];
        if (!is_ascii_alpha(c) && !is_ascii_digit(c) && c != '+' && c != '-' && c != '.') {
            return std::nullopt;
        }
    }
    return ascii_lower(uri.substr(0, colon));
}

bool is_unicode_whitespace_or_control(char32_t cp) noexcept {
    return cp <= 0x20U || cp == 0x7FU || (cp >= 0x80U && cp <= 0x9FU) || cp == 0xA0U ||
           cp == 0x1680U || (cp >= 0x2000U && cp <= 0x200AU) || cp == 0x2028U || cp == 0x2029U ||
           cp == 0x202FU || cp == 0x205FU || cp == 0x3000U;
}

bool is_rfc6570_operator(char c) noexcept {
    return c == '+' || c == '#' || c == '.' || c == '/' || c == ';' || c == '?' || c == '&';
}

bool is_rfc6570_forbidden_ascii(unsigned char byte) noexcept {
    if (byte <= 0x20U || byte == 0x7FU) {
        return true;
    }
    switch (static_cast<char>(byte)) {
    case '"':
    case '<':
    case '>':
    case '\\':
    case '^':
    case '`':
    case '{':
    case '|':
    case '}':
        return true;
    default:
        return false;
    }
}

std::optional<std::size_t> parse_rfc6570_varchar(std::string_view text, std::size_t i) noexcept {
    if (i >= text.size()) {
        return std::nullopt;
    }
    const char c = text[i];
    if (is_ascii_alpha(c) || is_ascii_digit(c) || c == '_') {
        return i + 1U;
    }
    if (c == '%' && i + 2U < text.size() && hex_digit(text[i + 1U]) >= 0 &&
        hex_digit(text[i + 2U]) >= 0) {
        return i + 3U;
    }
    return std::nullopt;
}

std::optional<std::size_t> parse_rfc6570_expression(std::string_view text,
                                                    std::size_t start) noexcept {
    std::size_t i = start + 1U;
    if (i < text.size() && is_rfc6570_operator(text[i])) {
        ++i;
    }
    while (true) {
        auto next = parse_rfc6570_varchar(text, i);
        if (!next) {
            return std::nullopt;
        }
        i = *next;
        while (i < text.size()) {
            if (text[i] == '.') {
                auto after_dot = parse_rfc6570_varchar(text, i + 1U);
                if (!after_dot) {
                    return std::nullopt;
                }
                i = *after_dot;
            } else if (auto more = parse_rfc6570_varchar(text, i)) {
                i = *more;
            } else {
                break;
            }
        }
        if (i < text.size() && text[i] == '*') {
            ++i;
        } else if (i < text.size() && text[i] == ':') {
            ++i;
            if (i >= text.size() || text[i] < '1' || text[i] > '9') {
                return std::nullopt;
            }
            ++i;
            for (int extra = 0; extra < 3 && i < text.size() && is_ascii_digit(text[i]); ++extra) {
                ++i;
            }
        }
        if (i >= text.size()) {
            return std::nullopt;
        }
        if (text[i] == ',') {
            ++i;
            continue;
        }
        if (text[i] == '}') {
            return i + 1U;
        }
        return std::nullopt;
    }
}

bool is_valid_rfc6570_template(std::string_view uri_template) noexcept {
    for (std::size_t i = 0; i < uri_template.size();) {
        const auto byte = static_cast<unsigned char>(uri_template[i]);
        if (byte == '{') {
            const auto next = parse_rfc6570_expression(uri_template, i);
            if (!next) {
                return false;
            }
            i = *next;
        } else if (byte == '%') {
            if (i + 2U >= uri_template.size() || hex_digit(uri_template[i + 1U]) < 0 ||
                hex_digit(uri_template[i + 2U]) < 0) {
                return false;
            }
            i += 3U;
        } else if (byte < 0x80U) {
            if (is_rfc6570_forbidden_ascii(byte)) {
                return false;
            }
            ++i;
        } else {
            const auto decoded = afd::detail::decode_utf8(uri_template, i);
            if (is_unicode_whitespace_or_control(decoded.code_point)) {
                return false;
            }
            i += decoded.byte_length;
        }
    }
    return true;
}

} // namespace uri_template_detail

Expected<std::string> validate_uri_template(std::string_view uri_template) {
    if (uri_template.empty()) {
        return unexpected(std::string("uriTemplate must not be empty"));
    }
    if (!afd::detail::is_valid_utf8(uri_template)) {
        return unexpected(std::string("uriTemplate is not valid UTF-8"));
    }
    if (!uri_template_detail::is_valid_rfc6570_template(uri_template)) {
        return unexpected(std::string("uriTemplate must be an RFC 6570 URI template"));
    }
    auto scheme = uri_template_detail::uri_scheme_lower(uri_template);
    if (!scheme) {
        return unexpected(std::string("uriTemplate must start with a literal scheme"));
    }
    return *scheme;
}

} // namespace mcp::surface
} // namespace v0_3
} // namespace afd
