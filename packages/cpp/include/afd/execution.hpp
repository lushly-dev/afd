// What batch, pipeline and stream execution share (packages/core/src/command-execution.ts and
// pipeline-executor.ts): one executor callback that every entry point delegates to.
#pragma once

#include "afd/command.hpp"
#include "afd/json.hpp"
#include "afd/result.hpp"
#include "afd/runtime.hpp"

#include <cstddef>
#include <functional>
#include <memory>
#include <string_view>

namespace afd {
inline namespace v0_3 {

/// Normative default maximum number of commands in a single batch (spec/execution-controls.md).
inline constexpr std::size_t default_max_batch_size = 500;

/// Normative default maximum concurrent commands in a single batch (spec/execution-controls.md).
inline constexpr std::size_t default_max_batch_parallelism = 16;

/// Executes one command. `CommandRegistry::execute` and `DirectClient::call` are the usual
/// executors; tests pass their own.
using CommandExecutor =
    std::function<CommandResult(std::string_view name, const Json& input, CommandContext& context)>;

/// An atomic batch's hold on its idempotency key (`spec/atomic-batch.md`, A13).
struct AtomicBatchReservation {
    /// The context the batch's entries and undo calls run with.
    CommandContext context;
    /// Why the batch is refused, once one of its calls has shown whose batch it is. The executor
    /// asks after every call. No handler of a refused batch runs. Never throws.
    std::function<std::optional<CommandError>()> refusal;
    /// Ends the hold: `spent` when an undo call was started, which refuses every repeat under the
    /// key, else releases it. Never throws.
    std::function<void(bool spent)> settle;
    /// Whether this batch held the key and one of its calls has shown that the key is its
    /// caller's, also once the hold has ended. Only then is a repeat under the key safe to advise
    /// (A14). Optional. Appended last. Never throws.
    std::function<bool()> held = {};
};

struct ExecutorOptions {
    /// Include exception messages in COMMAND_EXECUTION_ERROR and STREAM_ERROR results.
    bool dev_mode = false;
    /// For deadlines, durations and timestamps. Defaults to `SystemClock`.
    std::shared_ptr<const Clock> clock;
    /// For generated pipeline IDs. Defaults to a `SystemRandom`.
    std::shared_ptr<RandomSource> random;
    /// Runs batch workers. Defaults to `InlineTaskRunner`.
    std::shared_ptr<TaskRunner> runner;
    /// Maximum number of commands accepted in a single batch (default: 500).
    std::size_t max_batch_size = default_max_batch_size;
    /// Maximum `options.parallelism` accepted in a single batch (default: 16).
    std::size_t max_batch_parallelism = default_max_batch_parallelism;
    /// Up-front validator for atomic batches (`spec/atomic-batch.md`, A5). Appended last.
    std::function<std::optional<CommandError>(std::string_view name, const Json& input,
                                              const CommandContext& context)>
        validate_command;
    /// Whether the registry explicitly marks `name` read-only (`mutation == false`).
    std::function<bool(std::string_view name)> is_read_only;
    /// Prepare a clean context for an atomic rollback undo call (`spec/atomic-batch.md`, A9).
    std::function<CommandContext(const CommandContext& context)> prepare_undo_context;
    /// Pre-execution check for an atomic rollback undo call (e.g., MCP confirmation gate).
    std::function<std::optional<CommandError>(std::string_view name, const Json& input,
                                              const CommandContext& context)>
        check_undo;
    /// Reserves an atomic batch's idempotency key, for the batch's context and timeout, once every
    /// entry has validated and before any runs (`spec/atomic-batch.md`, A13): the reservation,
    /// which also carries the refusal of a repeat, or `std::nullopt` for a batch that runs without
    /// one.
    std::function<std::optional<AtomicBatchReservation>(const CommandContext& context,
                                                        std::optional<double> timeout_ms)>
        reserve_batch;
    /// What the command `name` declares about repeats (`spec/idempotency.md`, D1). Without it,
    /// every command counts as declaring nothing, so an atomic batch rolls back when an entry is
    /// still running elsewhere (`spec/atomic-batch.md`, A14). Appended last.
    std::function<std::optional<IdempotencySupport>(std::string_view name)> idempotency_of;
};

} // namespace v0_3
} // namespace afd
