// The YAML 1.2 Core Schema scalar resolver and character helpers shared by the skill frontmatter
// parser (spec/mcp-resources.md, S2). Internal to afd_mcp_stdio.
#pragma once

#include "afd/expected.hpp"
#include "afd/json.hpp"

#include <optional>
#include <string>
#include <string_view>

namespace afd::inline v0_3::mcp::surface::frontmatter_scalar {

[[nodiscard]] bool is_space_or_tab(char c) noexcept;
[[nodiscard]] bool is_digit(char c) noexcept;
[[nodiscard]] bool is_octal_digit(char c) noexcept;
/// The value of a hexadecimal digit, or -1.
[[nodiscard]] int hex_value(char c) noexcept;
/// `text` without leading and trailing spaces and tabs.
[[nodiscard]] std::string_view trim_spaces(std::string_view text) noexcept;
/// The error for a YAML indicator S2 forbids (tag, anchor, alias, directive, reserved), or none.
[[nodiscard]] std::optional<std::string> forbidden_indicator_error(char c);
/// A plain scalar resolved with the YAML 1.2 Core Schema (section 10.3.2), refusing non-finite
/// numbers.
[[nodiscard]] Expected<Json> resolve_plain_scalar(std::string_view raw);

} // namespace afd::inline v0_3::mcp::surface::frontmatter_scalar
