// A guarded assertion message for afd::Expected results. Test-only, not installed.
//
// doctest builds an assertion's message even when the assertion passes (under `-s`), so a
// message that reads `x.error()` on an Expected holding a value is undefined behaviour; in
// practice the test hangs. Name `afd_test::problem(x)` in the message instead.
#pragma once

#include <string>

namespace afd_test {

/// Why `result` failed, or "" when it holds a value. Reads `.error().message` when the error
/// carries one (afd::JsonParseError, afd::CommandError), and the error itself when it is a string.
template <typename Expected>
std::string problem(const Expected& result) {
    if (result.has_value()) {
        return std::string();
    }
    if constexpr (requires { result.error().message; }) {
        return std::string(result.error().message);
    } else {
        return std::string(result.error());
    }
}

} // namespace afd_test
