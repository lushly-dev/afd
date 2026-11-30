// The allow list of the client a call came through, carried on the context so the engine names
// only commands that list admits (spec/recovery.md, rule 2).
#pragma once

#include "afd/command.hpp"

#include <functional>
#include <string_view>

#include "detail/call_state.hpp"

namespace afd {
inline namespace v0_3 {
namespace detail {

// Opaque outside the library: only `DirectClient` sets it, from `DirectClientOptions::allow`.
struct CallerAllow {
    std::function<bool(std::string_view)> allows;
};

// Whether the client's allow list (if any) admits `name`.
inline bool caller_allows(const CommandContext& context, std::string_view name) {
    const CallState* state = read_call_state(context);
    return !state || !state->caller_allow || !state->caller_allow->allows ||
           state->caller_allow->allows(name);
}

} // namespace detail
} // namespace v0_3
} // namespace afd
