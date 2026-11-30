#include "afd/expected.hpp"

#include <cstdio>
#include <cstdlib>

namespace afd {
inline namespace v0_3 {
namespace detail {

[[noreturn]] void expected_trap(const char* message) noexcept {
    if (message != nullptr) {
        std::fputs(message, stderr);
        std::fputc('\n', stderr);
        std::fflush(stderr);
    }
    std::abort();
}

} // namespace detail
} // namespace v0_3
} // namespace afd
