#include "afd/version.hpp"

#include <type_traits>

namespace afd {
inline namespace v0_3 {

static_assert(std::is_same_v<decltype(&::afd::AFD_ABI_NAMESPACE::library_version),
                             decltype(&::afd::v0_3::library_version)>,
              "inline namespace v0_3 does not match PROJECT_VERSION in CMakeLists.txt");

std::string_view library_version() noexcept {
    return AFD_VERSION_STRING;
}

} // namespace v0_3
} // namespace afd
