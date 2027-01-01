// Private: per-call engine state carried by `CommandContext::call_state` behind a single
// `std::shared_ptr` so copying `CommandContext` on the hot path does not copy 17 internal fields.
// Not installed.
#pragma once

#include "afd/command.hpp"

#include <atomic>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace afd {
inline namespace v0_3 {
namespace detail {

struct JournalCallState;
struct DirectApprovalState;
class McpApprovalRelay;
class UpFrontApproval;
class ApproverCall;
struct JournaledContextFields;
struct ApprovalAdmission;
struct RawOutputBudgetAsk;
struct CallerAllow;
struct IdempotencyKeyMark;
struct IdempotencyConnection;
struct IdempotencyNote;
class AtomicGuard;

struct CallState {
    std::shared_ptr<JournalCallState> journal;
    bool direct_call = false;
    std::shared_ptr<DirectApprovalState> direct_approval;
    bool remote = false;
    std::shared_ptr<const std::function<bool(const CommandDefinition&, const CommandContext&)>>
        is_command_listed;
    std::optional<std::string> tool_strategy;
    std::optional<std::vector<std::string>> first_class_tools;
    std::shared_ptr<McpApprovalRelay> mcp_approval_relay;
    std::shared_ptr<UpFrontApproval> up_front_approval;
    std::shared_ptr<const JournaledContextFields> journaled_fields;
    std::shared_ptr<ApprovalAdmission> approval_admission;
    std::shared_ptr<const RawOutputBudgetAsk> output_budget_meta_ask;
    std::optional<double> default_timeout_ms;
    bool deadline_armed = false;
    std::shared_ptr<const CallerAllow> caller_allow;
    std::shared_ptr<ApproverCall> approver_call;
    std::shared_ptr<const IdempotencyKeyMark> idempotency_key_mark;
    std::shared_ptr<const IdempotencyConnection> idempotency_connection;
    std::shared_ptr<IdempotencyNote> idempotency_note;
    /// The guard of the atomic batch the call is part of (`spec/atomic-batch.md`, A13). The
    /// registry takes it off when the call is dispatched.
    std::shared_ptr<AtomicGuard> atomic_guard;
    std::function<std::optional<CommandError>(std::string_view, const Json&)> check_undo;
};

[[nodiscard]] inline const CallState* read_call_state(const CommandContext& context) noexcept {
    return context.call_state.get();
}

[[nodiscard]] inline bool has_approver_call(const CommandContext& context) noexcept {
    const CallState* state = read_call_state(context);
    return state != nullptr && state->approver_call != nullptr;
}

[[nodiscard]] inline std::optional<double>
call_default_timeout_ms(const CommandContext& context) noexcept {
    const CallState* state = read_call_state(context);
    return state != nullptr ? state->default_timeout_ms : std::nullopt;
}

/// Returns a uniquely-owned `CallState` for `context`, allocating one when absent and copying on
/// write when shared with another `CommandContext` (such as a parent call or batch/pipeline
/// template). Shared channels inside `CallState` (`journal`, `direct_approval`, etc.) remain
/// shared via their own `std::shared_ptr`s while replacing a field never mutates another context.
[[nodiscard]] inline CallState& mutate_call_state(CommandContext& context) {
    if (!context.call_state) {
        context.call_state = std::make_shared<CallState>();
    } else if (context.call_state.use_count() != 1) {
        context.call_state = std::make_shared<CallState>(*context.call_state);
    } else {
        // Pair with the releasing decrement in another thread's `std::shared_ptr` destructor
        // before mutating the now-solely-owned `CallState` in place ([atomics.fences]/2).
        std::atomic_thread_fence(std::memory_order_acquire);
    }
    return *context.call_state;
}

} // namespace detail
} // namespace v0_3
} // namespace afd
