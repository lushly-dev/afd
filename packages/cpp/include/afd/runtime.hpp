// Runtime seams: time, randomness and cancellation. Hosts and tests inject these; afd-cpp never
// reads ambient time or randomness directly (proposal D4).
#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <type_traits>

namespace afd {
inline namespace v0_3 {

namespace detail {
struct TapedClock;
struct TapedRandom;
} // namespace detail

/// A source of time. `steady_ms` is monotonic, for durations and deadlines. `wall_ms` is
/// milliseconds since the Unix epoch, for timestamps.
class Clock {
public:
    virtual ~Clock() = default;
    [[nodiscard]] virtual double steady_ms() const = 0;
    [[nodiscard]] virtual std::int64_t wall_ms() const = 0;
    /// Internal to the command journal: set only on the clock its recorder puts on a context, so
    /// a call that must stay off the tape finds the clock under it. Do not override.
    [[nodiscard]] virtual const detail::TapedClock* journal_tape() const noexcept {
        return nullptr;
    }
};

/// The real clock: `std::chrono::steady_clock` and `std::chrono::system_clock`.
class SystemClock final : public Clock {
public:
    [[nodiscard]] double steady_ms() const override;
    [[nodiscard]] std::int64_t wall_ms() const override;
};

/// A clock that moves only when told to. For deterministic tests, replays and simulations.
/// TypeScript's `ManualClock`.
class ManualClock final : public Clock {
public:
    explicit ManualClock(std::int64_t wall_ms = 0) : wall_origin_ms_(wall_ms) {}
    [[nodiscard]] double steady_ms() const override;
    [[nodiscard]] std::int64_t wall_ms() const override;
    /// Moves both clocks forward by `ms` (backward when negative).
    void advance(double ms);
    /// Resets wall time, including any fractional advance. The steady clock does not move.
    void set(std::int64_t wall_ms);

private:
    struct Sum {
        double value = 0;
        double correction = 0;
        void add(double ms);
    };

    mutable std::mutex mutex_;
    Sum steady_ms_;
    std::int64_t wall_origin_ms_;
    std::uint64_t whole_ms_ = 0;
    Sum fraction_ms_;
};

/// A clock stopped at `wall_ms` (milliseconds since the Unix epoch). TypeScript's `fixedClock`;
/// unlike it, the instant is epoch milliseconds only (no ISO string).
std::shared_ptr<ManualClock> fixed_clock(std::int64_t wall_ms = 0);

/// A source of uniform random numbers in [0, 1).
class RandomSource {
public:
    virtual ~RandomSource() = default;
    [[nodiscard]] virtual double next() = 0;
    /// The seed this source was created from, when it is seeded (for journals and replay).
    [[nodiscard]] virtual std::optional<std::string> seed() const { return std::nullopt; }
    /// Internal to the command journal, as `Clock::journal_tape` is. Do not override.
    [[nodiscard]] virtual const detail::TapedRandom* journal_tape() const noexcept {
        return nullptr;
    }
};

/// The real random source: a thread-safe `std::mt19937_64` seeded from `std::random_device`. Not
/// reproducible. The default wherever afd-cpp needs randomness.
class SystemRandom final : public RandomSource {
public:
    SystemRandom();
    ~SystemRandom() override;
    SystemRandom(const SystemRandom&) = delete;
    SystemRandom& operator=(const SystemRandom&) = delete;
    [[nodiscard]] double next() override;

private:
    struct State;
    std::unique_ptr<State> state_;
};

/// A reproducible random source: the same seed always gives the same sequence, the same one
/// TypeScript's `seededRandom(seed)` gives. The generator is mulberry32, seeded with the FNV-1a
/// (32-bit) hash of the seed's UTF-8 bytes. Thread-safe. Fast and well distributed, and not
/// suitable for secrets.
class SeededRandom final : public RandomSource {
public:
    explicit SeededRandom(std::string seed);
    /// Seeds are strings, as in TypeScript. Deleted so that a former numeric seed fails to
    /// compile; `SeededRandom(0)` would otherwise construct a `std::string` from a null pointer.
    template <class Integer>
        requires std::is_integral_v<Integer>
    SeededRandom(Integer) = delete;
    [[nodiscard]] double next() override;
    [[nodiscard]] std::optional<std::string> seed() const override { return seed_; }

private:
    std::string seed_;
    std::atomic<std::uint32_t> state_;
};

namespace detail {
struct CancellationState {
    std::atomic<bool> cancelled{false};
    std::optional<double> deadline_ms;
    std::shared_ptr<const Clock> clock;
    /// Cancelling the parent cancels this state too (TypeScript's `AbortSignal.any`).
    std::shared_ptr<const CancellationState> parent;
};
} // namespace detail

/// Cooperative cancellation, the C++ counterpart of TypeScript's `AbortSignal`. A handler polls
/// `is_cancelled()`; nothing is ever interrupted. A default-constructed token is never cancelled.
class CancellationToken {
public:
    CancellationToken() = default;

    /// True once the source cancels, or once the deadline (if any) has passed.
    [[nodiscard]] bool is_cancelled() const noexcept;
    /// The steady-clock deadline, in `Clock::steady_ms` units, if one is set.
    [[nodiscard]] std::optional<double> deadline_ms() const noexcept;
    /// Whether this token's own deadline (not a parent's cancellation) has passed.
    [[nodiscard]] bool deadline_passed() const noexcept;

private:
    friend class CancellationSource;
    explicit CancellationToken(std::shared_ptr<detail::CancellationState> state)
        : state_(std::move(state)) {}
    std::shared_ptr<detail::CancellationState> state_;
};

/// Owns cancellation for one operation and hands out tokens for it.
class CancellationSource {
public:
    CancellationSource();
    /// A source whose tokens also report cancelled once `clock.steady_ms()` passes `deadline_ms`.
    CancellationSource(double deadline_ms, std::shared_ptr<const Clock> clock);
    /// A source whose tokens also report cancelled when `parent` does, and, when `deadline_ms` is
    /// set, once `clock.steady_ms()` passes it.
    CancellationSource(const CancellationToken& parent, std::optional<double> deadline_ms,
                       std::shared_ptr<const Clock> clock);

    [[nodiscard]] CancellationToken token() const { return CancellationToken(state_); }
    void cancel() noexcept { state_->cancelled.store(true); }

private:
    std::shared_ptr<detail::CancellationState> state_;
};

/// Runs work items, possibly concurrently (proposal D4). Batch execution hands it one task per
/// worker; `parallelism` is honored only as far as the runner allows.
class TaskRunner {
public:
    virtual ~TaskRunner() = default;
    /// Runs `task(0)` through `task(count - 1)` and returns once every one has finished.
    virtual void run_all(std::size_t count, const std::function<void(std::size_t)>& task) = 0;
};

/// Runs tasks one after another on the calling thread. The default, and the only runner in
/// builds without threads (Emscripten). Batch `parallelism` is then an upper bound only.
class InlineTaskRunner final : public TaskRunner {
public:
    void run_all(std::size_t count, const std::function<void(std::size_t)>& task) override;
};

#if AFD_ENABLE_THREADS
/// Runs each task on its own `std::thread` (the first on the calling thread) and joins them.
/// Handlers then run concurrently, so they must be thread-safe. Started workers are always joined.
/// With exceptions enabled, task exceptions are rethrown on the caller after joining all tasks;
/// thread-start failures propagate after joining every worker that already started.
class ThreadTaskRunner final : public TaskRunner {
public:
    void run_all(std::size_t count, const std::function<void(std::size_t)>& task) override;
};
#endif

} // namespace v0_3
} // namespace afd
