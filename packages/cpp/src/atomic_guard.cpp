// The guard of an atomic batch's idempotency key (packages/server/src/atomic-batch-guard.ts).
#include "detail/atomic_guard.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <utility>

#include "detail/call_state.hpp"
#include "detail/exceptions.hpp"

namespace afd {
inline namespace v0_3 {
namespace detail {
namespace {

// The command name the guard is kept under, which no command can take.
constexpr std::string_view guard_command = "afd-batch";

// The digest of every guard. It covers no entry on purpose: a spent key refuses every atomic batch
// the caller sends under it, because its entries' records stay under the same key.
constexpr const char* guard_digest = "atomic";

// The sum of two times that are not negative, or the largest one there is.
std::int64_t saturating_add(std::int64_t a, std::int64_t b) {
    constexpr std::int64_t most = (std::numeric_limits<std::int64_t>::max)();
    return a > most - b ? most : a + b;
}

CommandError rolled_back_key_error() {
    return create_error(
        error_codes::IDEMPOTENCY_KEY_REUSED,
        "An earlier atomic batch with this idempotency key started to roll back",
        {.suggestion = "Nothing ran. Resolve what the earlier batch reported, then send the batch "
                       "with a new idempotency key.",
         .retryable = false,
         .recovery = Recovery{.kind = RecoveryKind::stop},
         .details =
             Json{{"meta", std::string(afd_idempotency_key_meta_key)}, {"reason", "rolled-back"}}});
}

} // namespace

AtomicGuard::AtomicGuard(IdempotencyStep step, std::optional<Actor> default_actor,
                         std::string principal, std::string scope, IdempotencyHold hold,
                         std::function<void(std::string_view)> report_error)
    : step_(std::move(step)), default_actor_(std::move(default_actor)),
      principal_(std::move(principal)), scope_(std::move(scope)),
      reservation_(std::move(hold.reservation)), report_error_(std::move(report_error)),
      held_(!hold.answer), reserved_(held_) {
    if (hold.answer) {
        answer_ = hold.answer->error ? std::move(hold.answer->error) : rolled_back_key_error();
    }
}

std::optional<CommandError> AtomicGuard::check_caller(const CommandContext& context) {
    if (!own_) {
        own_ = idempotency_principal(context, default_actor_) == principal_;
        if (!*own_) {
            settle(false);
        }
    }
    return refusal();
}

std::optional<CommandError> AtomicGuard::refusal() const {
    return own_.value_or(false) ? answer_ : std::nullopt;
}

void AtomicGuard::settle(bool spent) {
    if (!held_) {
        return;
    }
    const auto settle_store = [&] {
        // Where no call got past middleware, no handler ran and nothing says whose batch this was.
        if (spent && own_.value_or(false)) {
            step_.store->complete(
                scope_, reservation_,
                IdempotencySettlement{.result = failure(rolled_back_key_error())});
        } else {
            step_.store->release(scope_, reservation_);
        }
        held_ = false;
    };
#if AFD_HAS_EXCEPTIONS
    try {
        settle_store();
    } catch (const std::exception& error) {
        report_error_(error.what());
    } catch (...) {
        report_error_("unknown exception from the idempotency store");
    }
#else
    settle_store();
#endif
}

std::shared_ptr<AtomicGuard> take_atomic_guard(CommandContext& context) {
    const CallState* state = read_call_state(context);
    if (state == nullptr || !state->atomic_guard) {
        return nullptr;
    }
    return std::exchange(mutate_call_state(context).atomic_guard, nullptr);
}

std::optional<AtomicBatchReservation> reserve_atomic_batch(AtomicGuardHost host,
                                                           const CommandContext& context,
                                                           std::optional<double> timeout_ms) {
    const CallIdempotencyKey key = resolve_idempotency_key(context);
    if (key.kind != CallIdempotencyKey::Kind::key) {
        return std::nullopt;
    }
    CommandContext caller = context;
    if (!caller.actor) {
        caller.actor = host.default_actor;
    }
    auto principal = idempotency_principal(caller, host.default_actor);
    auto scope = principal ? idempotency_scope(*principal, guard_command, key.key + ":atomic")
                           : std::nullopt;
    if (!scope) {
        return std::nullopt;
    }
    const std::int64_t now = host.clock.wall_ms();
    // No timeout is too long: 2^53 - 1 is the largest one JSON carries exactly.
    const auto timeout = static_cast<std::int64_t>(
        std::ceil((std::min)(timeout_ms.value_or(0.0), 9007199254740991.0)));
    const IdempotencyReservationRequest request{
        .digest = guard_digest,
        .reserved_at = now,
        // The batch's own records are made after this one and live for `ttl_ms`, so twice that
        // outlives them all for as long as the batch runs for less than `ttl_ms` (S8).
        .expires_at = saturating_add(saturating_add(now, host.step.ttl_ms), host.step.ttl_ms),
        .lease_ends_at = saturating_add(saturating_add(now, timeout), host.step.lease_ms)};
    IdempotencyHold hold =
        reserve_idempotency_scope(*host.step.store, *scope, request, now, host.report_error);
    auto guard = std::make_shared<AtomicGuard>(std::move(host.step), std::move(host.default_actor),
                                               std::move(*principal), std::move(*scope),
                                               std::move(hold), std::move(host.report_error));
    AtomicBatchReservation reservation{.context = context,
                                       .refusal = [guard] { return guard->refusal(); },
                                       .settle = [guard](bool spent) { guard->settle(spent); },
                                       .held = [guard] { return guard->held(); }};
    mutate_call_state(reservation.context).atomic_guard = std::move(guard);
    return reservation;
}

} // namespace detail
} // namespace v0_3
} // namespace afd
