// Private: the guard of an atomic batch's idempotency key (spec/atomic-batch.md, A13): one record
// per caller and key, in the idempotency step's store, that refuses a repeat of a batch whose
// rollback began. TypeScript's `packages/server/src/atomic-batch-guard.ts`. Not installed.
#pragma once

#include "afd/command.hpp"
#include "afd/execution.hpp"
#include "afd/registry.hpp"

#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

#include "detail/idempotency.hpp"

namespace afd {
inline namespace v0_3 {
namespace detail {

/// The key of one running batch: held by it, or by an earlier batch when it has an `answer`. Used
/// by one call at a time, as the batch's entries are.
class AtomicGuard {
public:
    AtomicGuard(IdempotencyStep step, std::optional<Actor> default_actor, std::string principal,
                std::string scope, IdempotencyHold hold,
                std::function<void(std::string_view)> report_error);

    /// Takes the first of the batch's calls to get past middleware as whose batch it is, and
    /// answers why the batch is refused. The key's record says nothing about another caller's
    /// batch, so that one is not refused, and a key it reserved is released.
    std::optional<CommandError> check_caller(const CommandContext& context);

    /// Why the batch is refused, once one of its calls has shown whose batch it is.
    [[nodiscard]] std::optional<CommandError> refusal() const;

    /// Whether this batch held the key and one of its calls has shown that the key is its
    /// caller's, also once the hold has ended (A14).
    [[nodiscard]] bool held() const { return reserved_ && own_.value_or(false); }

    /// Ends the hold: `spent` when an undo call was started, which refuses every repeat under the
    /// key, else releases it. A store that fails is reported, and leaves the guard unsettled, which
    /// refuses a repeat too (S7).
    void settle(bool spent);

private:
    IdempotencyStep step_;
    std::optional<Actor> default_actor_;
    std::string principal_;
    std::string scope_;
    std::string reservation_;
    std::optional<CommandError> answer_;
    std::function<void(std::string_view)> report_error_;
    bool held_;
    /// Whether this batch made the reservation, also once it is settled.
    bool reserved_;
    /// Whether the batch is the caller's the key was reserved for: unset until a call shows it.
    std::optional<bool> own_;
};

/// Takes the guard of the atomic batch the call is part of off `context`: null for any other call.
std::shared_ptr<AtomicGuard> take_atomic_guard(CommandContext& context);

/// What `reserve_atomic_batch` needs of the registry.
struct AtomicGuardHost {
    IdempotencyStep step;
    /// The step's clock: the registry's, never the caller's (S8).
    const Clock& clock;
    /// The registry's default actor, which names no one on a connection (S3).
    std::optional<Actor> default_actor;
    std::function<void(std::string_view)> report_error;
};

/// Reserves the key of an atomic batch for its caller (A13). Answers `std::nullopt`, for a batch
/// that runs without a guard, when it carries no valid key or comes from a caller the host cannot
/// identify (S3).
///
/// The caller is the one `context` names before any middleware runs, with the registry's default
/// actor applied as each call applies it, and middleware may still name another. So the first call
/// to get past middleware decides whether this was the caller's batch, and a repeat is refused
/// there, before that call's handler (`AtomicGuard::check_caller`).
std::optional<AtomicBatchReservation> reserve_atomic_batch(AtomicGuardHost host,
                                                           const CommandContext& context,
                                                           std::optional<double> timeout_ms);

} // namespace detail
} // namespace v0_3
} // namespace afd
