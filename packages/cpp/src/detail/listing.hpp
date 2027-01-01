// Request-local MCP descriptions. Execution always uses the original registry.
#pragma once

#include "afd/registry.hpp"

#include <algorithm>
#include <unordered_set>

#include "detail/call_state.hpp"
#include "detail/exceptions.hpp"

namespace afd::inline v0_3::detail {

inline bool host_lists(const CommandDefinition& command, const CommandContext& context) {
    const auto* state = read_call_state(context);
    if (!state || !state->is_command_listed)
        return true;
#if AFD_HAS_EXCEPTIONS
    try {
#endif
        return (*state->is_command_listed)(command, context);
#if AFD_HAS_EXCEPTIONS
    } catch (...) {
        return false;
    }
#endif
}

inline auto listed_commands(const CommandRegistry& registry, const CommandContext& context) {
    auto commands = registry.list_by_exposure(Interface::mcp);
    const auto* state = read_call_state(context);
    if (!state || !state->is_command_listed)
        return commands;

    std::unordered_set<std::string> names;
    std::erase_if(commands, [&](const auto& command) {
        if (!host_lists(command->definition, context))
            return true;
        names.insert(command->definition.name);
        return false;
    });
    // Keep the names alive even when replacing a command's description.
    for (auto& command : commands) {
        if (command->definition.prerequisites.empty())
            continue;
        auto copy = std::make_shared<RegisteredCommand>(*command);
        std::erase_if(copy->definition.prerequisites,
                      [&](const auto& name) { return !names.contains(name); });
        command = std::move(copy);
    }
    return commands;
}

CommandError unknown_command(std::string_view name, const std::vector<std::string>& candidates,
                             bool remote);

// Invoke host code only after the registry has released its lookup lock.
inline void filter_suggestions(const CommandRegistry& registry, const CommandContext& context,
                               std::vector<std::string>& names) {
    const auto* state = read_call_state(context);
    if (!state || !state->is_command_listed)
        return;
    std::erase_if(names, [&](const auto& name) {
        const auto command = registry.get(name);
        return !command || !host_lists(command->definition, context);
    });
}

} // namespace afd::inline v0_3::detail
