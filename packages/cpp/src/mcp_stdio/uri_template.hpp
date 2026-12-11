// Private: RFC 6570 URI template validator for `afd::mcp_stdio` (spec/mcp-resources.md, R5).
// Not installed.
#pragma once

#include "afd/expected.hpp"

#include <string>
#include <string_view>

namespace afd {
inline namespace v0_3 {
namespace mcp::surface {

/// Validates a URI template for R5: valid UTF-8, RFC 6570 grammar with erratum 6937 (allowing `'`
/// in literals), no whitespace or control characters, and starting with a literal RFC 3986 scheme.
/// Returns the lowercase scheme on success.
[[nodiscard]] Expected<std::string> validate_uri_template(std::string_view uri_template);

} // namespace mcp::surface
} // namespace v0_3
} // namespace afd
