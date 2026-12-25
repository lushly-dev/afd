// Batch execution (packages/core/src/command-execution.ts `executeBatch`, batch.ts aggregation).
#include "afd/batch.hpp"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <mutex>

#include "detail/dispatch_id.hpp"
#include "detail/exceptions.hpp"
#include "detail/idempotency.hpp"
#include "detail/json_io.hpp"
#include "detail/utf8.hpp"

namespace afd {
inline namespace v0_3 {
namespace {

constexpr char invalid_batch_suggestion[] =
    "Provide at least one command with a nonempty command name and optional string ID, and valid "
    "boolean stopOnError, nonnegative timeout, and positive integer parallelism options";

std::shared_ptr<const Clock> clock_of(const ExecutorOptions& options) {
    return options.clock ? options.clock : std::make_shared<SystemClock>();
}

CommandError invalid_batch_error() {
    return create_error(error_codes::INVALID_BATCH_REQUEST, "Invalid batch request envelope",
                        {.suggestion = invalid_batch_suggestion});
}

// What a caller does about a keyed atomic batch whose entries stay in place (A13, A14).
std::string missing_only(const std::string& label, bool wait) {
    return (wait ? "Wait for " + label + " to end, then check" : std::string("Check")) +
           " which entries are in effect, and send only the missing ones with a new idempotency "
           "key";
}

BatchResult rejected(const Clock& clock) {
    const std::string now = wire::iso8601_utc(clock.wall_ms());
    return create_failed_batch_result(
        invalid_batch_error(),
        {.total_ms = 0, .average_ms = 0, .started_at = now, .completed_at = now});
}

bool valid_options(const BatchOptions& options) {
    if (options.timeout && !(std::isfinite(*options.timeout) && *options.timeout >= 0)) {
        return false;
    }
    return !options.parallelism || *options.parallelism > 0;
}

bool valid_request(const BatchRequest& request) {
    if (request.commands.empty()) {
        return false;
    }
    for (const auto& command : request.commands) {
        if (detail::is_blank(command.command)) {
            return false;
        }
    }
    return !request.options || valid_options(*request.options);
}

// Runs one command and turns an escaping exception into a result (TypeScript's `settle`).
CommandResult settle(const CommandExecutor& execute, std::string_view name, const Json& input,
                     CommandContext& context, bool dev_mode) {
#if AFD_HAS_EXCEPTIONS
    try {
        return execute(name, input, context);
    } catch (const std::exception& error) {
        return execution_failure(error.what(), dev_mode);
    } catch (...) {
        return execution_failure("unknown exception", dev_mode);
    }
#else
    (void)dev_mode;
    return execute(name, input, context);
#endif
}

std::string reasoning_for(const BatchSummary& summary) {
    std::string out =
        "Executed " + std::to_string(summary.total) + " command" + (summary.total == 1 ? "" : "s");
    if (summary.success_count == summary.total) {
        return out + ": all succeeded";
    }
    std::string details;
    const auto add = [&](std::int64_t count, const char* word) {
        if (count > 0) {
            details += (details.empty() ? "" : ", ") + std::to_string(count) + " " + word;
        }
    };
    add(summary.success_count, "succeeded");
    add(summary.failure_count, "failed");
    add(summary.skipped_count, "skipped");
    return out + ": " + details;
}

} // namespace

std::optional<CommandError> check_batch_limits(const BatchRequest& request,
                                               std::size_t max_batch_size,
                                               std::size_t max_batch_parallelism) {
    const std::size_t effective_max_size =
        max_batch_size == 0 ? default_max_batch_size : max_batch_size;
    const std::size_t effective_max_parallelism =
        max_batch_parallelism == 0 ? default_max_batch_parallelism : max_batch_parallelism;
    const std::string hint = "Send between 1 and " + std::to_string(effective_max_size) +
                             " commands with parallelism at most " +
                             std::to_string(effective_max_parallelism);
    if (request.commands.size() > effective_max_size) {
        return create_error(error_codes::INVALID_BATCH_REQUEST,
                            "Batch size " + std::to_string(request.commands.size()) +
                                " exceeds maximum of " + std::to_string(effective_max_size) +
                                " commands",
                            {.suggestion = hint,
                             .retryable = false,
                             .details = Json{{"count", request.commands.size()},
                                             {"maxBatchSize", effective_max_size}}});
    }
    const std::int64_t requested_parallelism =
        request.options && request.options->parallelism ? *request.options->parallelism : 1;
    if (requested_parallelism > static_cast<std::int64_t>(effective_max_parallelism)) {
        return create_error(error_codes::INVALID_BATCH_REQUEST,
                            "Batch parallelism " + std::to_string(requested_parallelism) +
                                " exceeds maximum of " + std::to_string(effective_max_parallelism),
                            {.suggestion = hint,
                             .retryable = false,
                             .details = Json{{"parallelism", requested_parallelism},
                                             {"maxBatchParallelism", effective_max_parallelism}}});
    }
    return std::nullopt;
}

Expected<BatchRequest, CommandError> parse_batch_request(const Json& request) {
    // Every member is optional-but-typed, so null counts as a wrong type, as in TypeScript.
    if (!request.is_object()) {
        return unexpected(invalid_batch_error());
    }
    const auto commands = request.find("commands");
    if (commands == request.end() || !commands->is_array() || commands->empty()) {
        return unexpected(invalid_batch_error());
    }
    BatchRequest parsed;
    for (const Json& entry : *commands) {
        if (!entry.is_object()) {
            return unexpected(invalid_batch_error());
        }
        const auto name = entry.find("command");
        if (name == entry.end() || !name->is_string()) {
            return unexpected(invalid_batch_error());
        }
        BatchCommand command;
        command.command = name->get<std::string>();
        if (const auto id = entry.find("id"); id != entry.end()) {
            if (!id->is_string()) {
                return unexpected(invalid_batch_error());
            }
            command.id = id->get<std::string>();
        }
        if (const auto input = entry.find("input"); input != entry.end()) {
            command.input = *input;
        }
        parsed.commands.push_back(std::move(command));
    }
    if (const auto options = request.find("options"); options != request.end()) {
        if (!options->is_object()) {
            return unexpected(invalid_batch_error());
        }
        BatchOptions batch_options;
        if (const auto stop = options->find("stopOnError"); stop != options->end()) {
            if (!stop->is_boolean()) {
                return unexpected(invalid_batch_error());
            }
            batch_options.stop_on_error = stop->get<bool>();
        }
        if (const auto timeout = options->find("timeout"); timeout != options->end()) {
            if (!timeout->is_number()) {
                return unexpected(invalid_batch_error());
            }
            batch_options.timeout = timeout->get<double>();
        }
        if (const auto parallelism = options->find("parallelism"); parallelism != options->end()) {
            const bool integral =
                parallelism->is_number_integer() ||
                (parallelism->is_number_float() &&
                 std::trunc(parallelism->get<double>()) == parallelism->get<double>() &&
                 std::fabs(parallelism->get<double>()) < 9007199254740992.0);
            if (!integral) {
                return unexpected(invalid_batch_error());
            }
            batch_options.parallelism = parallelism->is_number_float()
                                            ? static_cast<std::int64_t>(parallelism->get<double>())
                                            : parallelism->get<std::int64_t>();
        }
        if (const auto atomic = options->find("atomic"); atomic != options->end()) {
            if (!atomic->is_boolean()) {
                return unexpected(invalid_batch_error());
            }
            batch_options.atomic = atomic->get<bool>();
        }
        parsed.options = batch_options;
    }
    if (!valid_request(parsed)) {
        return unexpected(invalid_batch_error());
    }
    return parsed;
}

bool is_batch_request(const Json& request) {
    return parse_batch_request(request).has_value();
}

bool is_batch_result(const Json& value) {
    return value.is_object() && value.contains("success") && value.contains("summary") &&
           value.contains("timing") && value.contains("results") && value["results"].is_array();
}

BatchRequest create_batch_request(std::vector<BatchCommand> commands,
                                  std::optional<BatchOptions> options) {
    for (std::size_t i = 0; i < commands.size(); ++i) {
        if (!commands[i].id) {
            commands[i].id = "cmd-" + std::to_string(i);
        }
    }
    return BatchRequest{std::move(commands), std::move(options)};
}

void to_json(Json& out, const BatchCommand& command) {
    out = Json::object();
    detail::put(out, "id", command.id);
    out["command"] = command.command;
    detail::put(out, "input", command.input);
}

void to_json(Json& out, const BatchOptions& options) {
    out = Json::object();
    detail::put(out, "stopOnError", options.stop_on_error);
    detail::put(out, "timeout", options.timeout);
    detail::put(out, "parallelism", options.parallelism);
    detail::put(out, "atomic", options.atomic);
}

void to_json(Json& out, const BatchRequest& request) {
    out = Json::object();
    out["commands"] = request.commands;
    detail::put(out, "options", request.options);
}

double calculate_batch_confidence(const std::vector<BatchCommandResult>& results) {
    if (results.empty()) {
        return 1;
    }
    std::size_t successes = 0;
    double confidence_sum = 0;
    for (const auto& entry : results) {
        if (entry.result.success) {
            ++successes;
            confidence_sum += entry.result.confidence.value_or(1.0);
        }
    }
    const double success_ratio =
        static_cast<double>(successes) / static_cast<double>(results.size());
    const double average = successes > 0 ? confidence_sum / static_cast<double>(successes) : 0;
    return success_ratio * 0.5 + average * 0.5;
}

BatchResult create_batch_result(std::vector<BatchCommandResult> results, BatchTiming timing,
                                std::optional<ResultMetadata> metadata) {
    BatchSummary summary;
    summary.total = static_cast<std::int64_t>(results.size());
    std::vector<BatchWarning> warnings;
    for (const auto& entry : results) {
        if (entry.result.success) {
            ++summary.success_count;
        } else if (entry.result.error && entry.result.error->code == error_codes::COMMAND_SKIPPED) {
            ++summary.skipped_count;
        }
        if (entry.result.warnings) {
            for (const auto& warning : *entry.result.warnings) {
                warnings.push_back({entry.id, warning.code, warning.message});
            }
        }
    }
    summary.failure_count = summary.total - summary.success_count - summary.skipped_count;

    BatchResult batch;
    batch.success = true;
    batch.confidence = calculate_batch_confidence(results);
    batch.reasoning = reasoning_for(summary);
    batch.results = std::move(results);
    batch.summary = summary;
    batch.timing = std::move(timing);
    if (!warnings.empty()) {
        batch.warnings = std::move(warnings);
    }
    batch.metadata = std::move(metadata);
    return batch;
}

BatchResult create_failed_batch_result(CommandError error, BatchTiming timing) {
    BatchResult batch;
    batch.success = false;
    batch.timing = std::move(timing);
    batch.timing.average_ms = 0;
    batch.confidence = 0;
    batch.reasoning = "Batch execution failed: " + error.message;
    batch.error = std::move(error);
    return batch;
}

static BatchResult stamp_atomic_failure(BatchResult batch, bool atomic) {
    if (atomic) {
        batch.summary.atomic = true;
        batch.summary.rolled_back = 0;
        batch.summary.not_rolled_back = std::vector<std::string>{};
    }
    return batch;
}

BatchResult execute_batch(const Json& request, const CommandExecutor& execute,
                          const CommandContext& context, const ExecutorOptions& options) {
    const bool atomic_requested =
        request.is_object() && request.contains("options") && request["options"].is_object() &&
        request["options"].contains("atomic") && request["options"]["atomic"].is_boolean() &&
        request["options"]["atomic"].get<bool>();
    auto parsed = parse_batch_request(request);
    if (!parsed) {
        return stamp_atomic_failure(rejected(*clock_of(options)), atomic_requested);
    }
    return execute_batch(*parsed, execute, context, options);
}

BatchResult execute_batch(const BatchRequest& request, const CommandExecutor& execute,
                          const CommandContext& context, const ExecutorOptions& options) {
    const auto clock = clock_of(options);
    const bool atomic_requested = request.options && request.options->atomic.value_or(false);
    if (!valid_request(request)) {
        return stamp_atomic_failure(rejected(*clock), atomic_requested);
    }
    if (auto limit_error =
            check_batch_limits(request, options.max_batch_size, options.max_batch_parallelism)) {
        const std::string now = wire::iso8601_utc(clock->wall_ms());
        return stamp_atomic_failure(
            create_failed_batch_result(
                std::move(*limit_error),
                {.total_ms = 0, .average_ms = 0, .started_at = now, .completed_at = now}),
            atomic_requested);
    }
    const std::string started_at = wire::iso8601_utc(clock->wall_ms());
    const double start = clock->steady_ms();

    const BatchOptions batch_options = request.options.value_or(BatchOptions{});
    const std::optional<double> deadline =
        batch_options.timeout ? std::optional<double>(start + *batch_options.timeout)
                              : std::nullopt;
    std::string batch_trace;
    if (context.trace_id && !context.trace_id->empty()) {
        batch_trace = *context.trace_id;
    } else {
        auto generated = detail::new_trace_id();
        if (!generated) {
            const std::string now = wire::iso8601_utc(clock->wall_ms());
            return stamp_atomic_failure(
                create_failed_batch_result(
                    create_error(error_codes::COMMAND_EXECUTION_ERROR,
                                 "Cannot draw a trace id: the secure random source failed",
                                 {.suggestion = "The system random source failed; try again later",
                                  .retryable = true}),
                    {.total_ms = 0, .average_ms = 0, .started_at = now, .completed_at = now}),
                atomic_requested);
        }
        batch_trace = std::move(*generated);
    }
    const CommandError timeout_error = create_error(
        error_codes::BATCH_TIMEOUT,
        "Batch timeout exceeded (" +
            (batch_options.timeout ? detail::format_number(*batch_options.timeout) : "undefined") +
            "ms)",
        {.suggestion = "Increase timeout or reduce the number of batch commands",
         .retryable = true,
         .recovery = Recovery{.kind = RecoveryKind::external}});
    const CommandError skipped_error =
        create_error(error_codes::COMMAND_SKIPPED,
                     "Command skipped because batch execution stopped after a failure",
                     {.suggestion = "Disable stopOnError to execute every command"});

    const CommandError cancelled_error =
        create_error(error_codes::COMMAND_CANCELLED, "Command cancelled before starting",
                     {.suggestion = "Start the command again if the result is still needed",
                      .retryable = false});

    const auto& commands = request.commands;
    if (batch_options.atomic.value_or(false)) {
        const auto fail_pre = [&](CommandError err) {
            const double elapsed = clock->steady_ms() - start;
            BatchResult res = create_failed_batch_result(
                std::move(err), {.total_ms = detail::round2(elapsed),
                                 .average_ms = 0,
                                 .started_at = started_at,
                                 .completed_at = wire::iso8601_utc(clock->wall_ms())});
            res.summary.atomic = true;
            res.summary.rolled_back = 0;
            res.summary.not_rolled_back = std::vector<std::string>{};
            ResultMetadata meta;
            meta.trace_id = batch_trace;
            res.metadata = std::move(meta);
            return res;
        };
        if (!options.validate_command) {
            return fail_pre(create_error(
                error_codes::UNSUPPORTED_OPTION,
                "Atomic batches require a host with up-front command validation",
                {.suggestion =
                     "Use a CommandRegistry or server with atomic-batch support, or omit atomic",
                 .retryable = false}));
        }
        const auto stop_pre = [&]() -> std::optional<CommandError> {
            if (context.cancellation.is_cancelled()) {
                return cancelled_error;
            }
            if (deadline && clock->steady_ms() >= *deadline) {
                return timeout_error;
            }
            return std::nullopt;
        };
        if (auto stopped_early = stop_pre()) {
            return fail_pre(std::move(*stopped_early));
        }

        for (std::size_t idx = 0; idx < commands.size(); ++idx) {
            if (auto stopped_now = stop_pre()) {
                return fail_pre(std::move(*stopped_now));
            }
            CommandContext val_ctx = context;
            val_ctx.trace_id = batch_trace;
            detail::derive_item_idempotency_key(context, val_ctx, IdempotencyRequestKind::batch,
                                                idx);
            const Json input = commands[idx].input.value_or(Json());
            std::optional<CommandError> val_err;
#if AFD_HAS_EXCEPTIONS
            try {
                val_err = options.validate_command(commands[idx].command, input, val_ctx);
            } catch (const std::exception& e) {
                val_err = execution_failure(e.what(), options.dev_mode).error;
            } catch (...) {
                val_err = execution_failure("Unknown exception", options.dev_mode).error;
            }
#else
            val_err = options.validate_command(commands[idx].command, input, val_ctx);
#endif
            if (val_err) {
                Json details = val_err->details && val_err->details->is_object() ? *val_err->details
                                                                                 : Json::object();
                details["commandId"] = commands[idx].id.value_or("cmd-" + std::to_string(idx));
                details["commandIndex"] = idx;
                details["command"] = commands[idx].command;
                val_err->details = std::move(details);
                return fail_pre(std::move(*val_err));
            }
        }
        if (auto after_val = stop_pre()) {
            return fail_pre(std::move(*after_val));
        }

        // A13: hold the request's key before any handler, or refuse a repeat of a rolled-back
        // batch.
        std::optional<AtomicBatchReservation> reservation;
        if (options.reserve_batch) {
#if AFD_HAS_EXCEPTIONS
            try {
                reservation = options.reserve_batch(context, batch_options.timeout);
            } catch (const std::exception& e) {
                return fail_pre(*execution_failure(e.what(), options.dev_mode).error);
            } catch (...) {
                return fail_pre(*execution_failure("Unknown exception", options.dev_mode).error);
            }
#else
            reservation = options.reserve_batch(context, batch_options.timeout);
#endif
            if (auto after_reserve = stop_pre()) {
                if (reservation) {
                    reservation->settle(false);
                }
                return fail_pre(std::move(*after_reserve));
            }
        }
        const CommandContext& call_context = reservation ? reservation->context : context;
        const auto refused = [&]() -> std::optional<CommandError> {
            return reservation ? reservation->refusal() : std::nullopt;
        };

        const auto run_single_atomic = [&](std::string_view cmd_name, const Json& input,
                                           CommandContext item_ctx,
                                           bool& did_timeout) -> CommandResult {
            if (deadline && clock->steady_ms() >= *deadline) {
                did_timeout = true;
                return failure(timeout_error);
            }
            CancellationSource cancellation(context.cancellation, deadline, clock);
            item_ctx.cancellation = cancellation.token();
            auto item_trace = detail::new_trace_id();
            if (!item_trace) {
                return failure(
                    create_error(error_codes::COMMAND_EXECUTION_ERROR,
                                 "Cannot draw a trace id: the secure random source failed",
                                 {.suggestion = "The system random source failed; try again later",
                                  .retryable = true}));
            }
            item_ctx.trace_id = std::move(*item_trace);
            CommandResult res = settle(execute, cmd_name, input, item_ctx, options.dev_mode);
            if (deadline && clock->steady_ms() >= *deadline) {
                did_timeout = true;
                cancellation.cancel();
                return failure(timeout_error);
            }
            return res;
        };

        std::vector<std::optional<BatchCommandResult>> atomic_results(commands.size());
        std::optional<std::size_t> failed_index;
        bool atomic_timed_out = false;
        bool atomic_cancelled = false;
        for (std::size_t idx = 0; idx < commands.size(); ++idx) {
            const std::string entry_id = commands[idx].id.value_or("cmd-" + std::to_string(idx));
            if (auto pre = stop_pre()) {
                if (pre->code == error_codes::BATCH_TIMEOUT) {
                    atomic_timed_out = true;
                } else {
                    atomic_cancelled = true;
                }
                failed_index = idx;
                atomic_results[idx] =
                    BatchCommandResult{entry_id, static_cast<std::int64_t>(idx),
                                       commands[idx].command, failure(std::move(*pre)), 0};
                break;
            }
            const double item_start = clock->steady_ms();
            CommandContext item_ctx = call_context;
            detail::derive_item_idempotency_key(call_context, item_ctx,
                                                IdempotencyRequestKind::batch, idx);
            const Json input = commands[idx].input.value_or(Json());
            bool item_timeout = false;
            CommandResult res =
                run_single_atomic(commands[idx].command, input, std::move(item_ctx), item_timeout);
            if (item_timeout) {
                atomic_timed_out = true;
            }
            if (auto refusal = refused()) {
                return fail_pre(std::move(*refusal));
            }
            const bool ok = res.success;
            atomic_results[idx] =
                BatchCommandResult{entry_id, static_cast<std::int64_t>(idx), commands[idx].command,
                                   std::move(res), detail::round2(clock->steady_ms() - item_start)};
            if (!ok) {
                failed_index = idx;
                break;
            }
        }

        const auto make_atomic_batch = [&](std::vector<BatchCommandResult> entries,
                                           std::int64_t rolled_back_count,
                                           std::vector<std::string> not_rolled_back_ids) {
            const double total_ms = clock->steady_ms() - start;
            ResultMetadata meta;
            meta.trace_id = batch_trace;
            const auto count = static_cast<double>(entries.size());
            BatchResult batch =
                create_batch_result(std::move(entries),
                                    {.total_ms = detail::round2(total_ms),
                                     .average_ms = detail::round2(total_ms / count),
                                     .started_at = started_at,
                                     .completed_at = wire::iso8601_utc(clock->wall_ms())},
                                    std::move(meta));
            batch.summary.atomic = true;
            batch.summary.rolled_back = rolled_back_count;
            batch.summary.not_rolled_back = std::move(not_rolled_back_ids);
            return batch;
        };

        if (!failed_index) {
            if (reservation) {
                reservation->settle(false);
            }
            std::vector<BatchCommandResult> ok_entries;
            ok_entries.reserve(commands.size());
            for (auto& entry : atomic_results) {
                ok_entries.push_back(std::move(*entry));
            }
            return make_atomic_batch(std::move(ok_entries), 0, {});
        }

        std::vector<BatchCommandResult> completed;
        completed.reserve(commands.size());
        for (std::size_t idx = 0; idx < commands.size(); ++idx) {
            if (atomic_results[idx]) {
                completed.push_back(std::move(*atomic_results[idx]));
                continue;
            }
            completed.push_back({commands[idx].id.value_or("cmd-" + std::to_string(idx)),
                                 static_cast<std::int64_t>(idx), commands[idx].command,
                                 failure(atomic_timed_out ? timeout_error
                                         : (atomic_cancelled || context.cancellation.is_cancelled())
                                             ? cancelled_error
                                             : skipped_error),
                                 0});
        }

        const auto undo_of = [](const BatchCommandResult& entry) -> std::optional<std::string> {
            if (!entry.result.undo_command || detail::is_blank(*entry.result.undo_command)) {
                return std::nullopt;
            }
            return *entry.result.undo_command;
        };
        const auto skip_read_only = [&](std::size_t idx) -> bool {
            return !undo_of(completed[idx]).has_value() && options.is_read_only &&
                   options.is_read_only(commands[idx].command);
        };
        // Whether the idempotency step replayed the entry, so this batch did not apply it (A8).
        const auto is_replay = [&](const BatchCommandResult& entry) -> bool {
            return reservation && entry.result.metadata &&
                   entry.result.metadata->extra.is_object() &&
                   entry.result.metadata->extra.value("idempotentReplay", Json()) == Json(true);
        };
        const auto idempotency_of = [&](std::size_t idx) -> std::optional<IdempotencySupport> {
            return options.idempotency_of ? options.idempotency_of(commands[idx].command)
                                          : std::nullopt;
        };
        const auto unrolled_from = [&](std::size_t from) -> std::vector<std::string> {
            std::vector<std::string> ids;
            for (std::size_t m = from + 1; m-- > 0;) {
                if (!skip_read_only(m)) {
                    ids.push_back(completed[m].id);
                }
            }
            return ids;
        };

        std::int64_t rolled_back = 0;
        std::vector<std::string> not_rolled_back;
        std::optional<CommandError> rollback_error;
        bool undo_started = false;
        const bool keyed =
            detail::resolve_idempotency_key(context).kind == detail::CallIdempotencyKey::Kind::key;
        const std::optional<CommandError> trigger = completed[*failed_index].result.error;
        // A14: another call is still running the entry, and may count on the earlier ones: undo
        // nothing.
        const bool runs_elsewhere = keyed && trigger &&
                                    trigger->code == error_codes::IDEMPOTENCY_IN_PROGRESS &&
                                    idempotency_of(*failed_index) == IdempotencySupport::keyed;
        if (runs_elsewhere && *failed_index > 0) {
            not_rolled_back = unrolled_from(*failed_index - 1);
        }
        for (std::size_t j = runs_elsewhere ? 0 : *failed_index; j-- > 0;) {
            const auto& entry = completed[j];
            if (skip_read_only(j)) {
                continue;
            }
            if (is_replay(entry)) {
                rollback_error = create_error(
                    error_codes::COMMAND_EXECUTION_ERROR,
                    "Entry '" + entry.id + "' (" + entry.command +
                        ") replayed an earlier call, so this batch did not apply it",
                    {.suggestion =
                         "Leave the entry in place: the earlier call reported it as applied",
                     .retryable = false});
                not_rolled_back = unrolled_from(j);
                break;
            }
            const auto undo_cmd = undo_of(entry);
            if (!undo_cmd) {
                rollback_error = create_error(
                    error_codes::COMMAND_EXECUTION_ERROR,
                    "Entry '" + entry.id + "' (" + entry.command +
                        ") has no undoCommand and is not marked read-only",
                    {.suggestion = "Return undoCommand/undoArgs or mark read-only commands with "
                                   "mutation: false",
                     .retryable = false});
                not_rolled_back = unrolled_from(j);
                break;
            }
            if (auto stopped_now = stop_pre()) {
                rollback_error = std::move(*stopped_now);
                not_rolled_back = unrolled_from(j);
                break;
            }
            undo_started = true;
            CommandContext undo_ctx = options.prepare_undo_context
                                          ? options.prepare_undo_context(call_context)
                                          : call_context;
            if (!options.prepare_undo_context) {
                undo_ctx.approval.reset();
            }
            detail::derive_undo_idempotency_key(context, undo_ctx, j);
            const Json undo_args = entry.result.undo_args.value_or(Json::object());
            if (options.check_undo) {
                std::optional<CommandError> check_err;
#if AFD_HAS_EXCEPTIONS
                try {
                    check_err = options.check_undo(*undo_cmd, undo_args, context);
                } catch (const std::exception& e) {
                    check_err = execution_failure(e.what(), options.dev_mode).error;
                } catch (...) {
                    check_err = execution_failure("Unknown exception", options.dev_mode).error;
                }
#else
                check_err = options.check_undo(*undo_cmd, undo_args, context);
#endif
                if (check_err) {
                    rollback_error = std::move(*check_err);
                    not_rolled_back = unrolled_from(j);
                    break;
                }
                if (auto after_check = stop_pre()) {
                    rollback_error = std::move(*after_check);
                    not_rolled_back = unrolled_from(j);
                    break;
                }
            }
            bool undo_timed_out = false;
            CommandResult undo_res =
                run_single_atomic(*undo_cmd, undo_args, std::move(undo_ctx), undo_timed_out);
            if (auto refusal = refused()) {
                return fail_pre(std::move(*refusal));
            }
            if (undo_res.success) {
                ++rolled_back;
                continue;
            }
            if (undo_timed_out) {
                rollback_error = timeout_error;
            } else if (undo_res.error) {
                rollback_error = std::move(*undo_res.error);
            } else {
                rollback_error = create_error(
                    error_codes::COMMAND_EXECUTION_ERROR, "Undo command '" + *undo_cmd + "' failed",
                    {.suggestion = "Inspect notRolledBack entries and reconcile manually",
                     .retryable = false});
            }
            not_rolled_back = unrolled_from(j);
            break;
        }

        if (reservation) {
            reservation->settle(undo_started);
        }
        const auto& failed_entry = completed[*failed_index];
        const std::string label = failed_entry.id + " (" + failed_entry.command + ")";
        Json details = {
            {"failedCommandId", failed_entry.id},    {"failedCommandIndex", failed_entry.index},
            {"failedCommand", failed_entry.command}, {"rolledBack", rolled_back},
            {"notRolledBack", not_rolled_back},
        };
        if (rollback_error) {
            details["rollbackError"] = Json(*rollback_error);
        }
        const auto joined = [](const std::vector<std::string>& ids) {
            std::string text;
            for (const auto& id : ids) {
                text += (text.empty() ? "" : ", ") + id;
            }
            return text;
        };
        const std::string joined_unrolled = joined(not_rolled_back);
        if (runs_elsewhere) {
            // The other call may still apply the later entries, and a `natural` entry that runs
            // again could overwrite one that is only replayed. So every entry must be answered by
            // its key or change nothing.
            const auto may_repeat = [&](std::size_t idx) {
                return idempotency_of(idx) == IdempotencySupport::keyed || skip_read_only(idx);
            };
            bool resumable = reservation && reservation->held && reservation->held() &&
                             trigger->retryable == true;
            for (std::size_t idx = 0; idx < completed.size(); ++idx) {
                resumable = resumable && may_repeat(idx);
            }
            const std::string message =
                "Atomic batch stopped at " + label +
                ", which is still running in another call: nothing was rolled back" +
                (joined_unrolled.empty() ? "" : ", still in effect: " + joined_unrolled);
            const std::string advice =
                resumable ? "Send the same batch again shortly with the same idempotency key" +
                                (joined_unrolled.empty()
                                     ? std::string()
                                     : ", and leave " + joined_unrolled + " in place until then")
                          : missing_only("the call that is running " + label, true);
            details["meta"] = std::string(afd_idempotency_key_meta_key);
            BatchResult batch =
                make_atomic_batch(std::move(completed), rolled_back, std::move(not_rolled_back));
            batch.success = false;
            batch.confidence = 0;
            batch.reasoning = message;
            batch.error = create_error(
                error_codes::IDEMPOTENCY_IN_PROGRESS, message,
                {.suggestion = advice,
                 .retryable = resumable,
                 .recovery = resumable ? Recovery{.kind = RecoveryKind::retry, .after_ms = 1000}
                                       : Recovery{.kind = RecoveryKind::external},
                 .details = std::move(details)});
            return batch;
        }
        // A repeat under a key whose rollback began would replay results that were undone (A13).
        const bool key_spent = undo_started && keyed;
        // A rollback stops at the first one it reaches, so none of these was undone.
        std::vector<std::string> replayed;
        for (std::size_t idx = 0; idx < *failed_index; ++idx) {
            if (is_replay(completed[idx]) && !skip_read_only(idx)) {
                replayed.push_back(completed[idx].id);
            }
        }
        // Undoing an entry left in place and repeating its key would replay it as a success (A13).
        const bool left_in_place =
            keyed && !not_rolled_back.empty() && (!undo_started || !replayed.empty());
        const auto trigger_is = [&trigger](std::string_view code) {
            return trigger && trigger->code == code;
        };
        // Under a new key nothing stops the failed entry from being applied twice.
        const bool uncertain_entry =
            trigger_is(error_codes::BATCH_TIMEOUT) || trigger_is(error_codes::COMMAND_CANCELLED) ||
            ((key_spent || left_in_place) && (trigger_is(error_codes::TIMEOUT) ||
                                              trigger_is(error_codes::COMMAND_EXECUTION_ERROR) ||
                                              trigger_is(error_codes::OUTCOME_UNKNOWN) ||
                                              trigger_is(error_codes::IDEMPOTENCY_IN_PROGRESS)));
        const std::string outcome_note =
            uncertain_entry ? " (entry may still have taken effect)" : "";
        std::string reasoning = not_rolled_back.empty()
                                    ? "Atomic batch failed at " + label + outcome_note +
                                          ": rolled back " + std::to_string(rolled_back) +
                                          " prior command" + (rolled_back == 1 ? "" : "s")
                                    : "Atomic batch failed at " + label + outcome_note +
                                          ": rolled back " + std::to_string(rolled_back) +
                                          " prior, " + std::to_string(not_rolled_back.size()) +
                                          " not rolled back (" + joined_unrolled + ")";
        if (!replayed.empty()) {
            reasoning += "; in effect from an earlier call: " + joined(replayed);
        } else if (key_spent && !not_rolled_back.empty()) {
            reasoning += "; reconcile " + joined_unrolled + " first";
        }
        std::string steps = uncertain_entry ? "Check whether " + label + " took effect" : "";
        if (!not_rolled_back.empty()) {
            steps += (uncertain_entry ? " and reconcile" : "Reconcile");
            steps += " entries not rolled back (" + joined_unrolled + ")";
        }
        // Only a failure that left nothing to check or reconcile can be sent again as it was.
        const bool retryable =
            !key_spent && steps.empty() && trigger && trigger->retryable.value_or(false);
        std::string suggestion;
        if (left_in_place) {
            suggestion = missing_only(label, uncertain_entry);
        } else if (key_spent && !steps.empty()) {
            suggestion = steps +
                         ", then send the batch again with a new idempotency key if nothing "
                         "it did is still in effect";
        } else if (key_spent) {
            suggestion = "Resolve the failure in the result of " + label +
                         ", then send the batch again with a new idempotency key";
        } else if (!steps.empty()) {
            suggestion = steps + " before retrying";
        } else {
            suggestion = trigger && trigger->suggestion
                             ? *trigger->suggestion
                             : "Fix the failing command and retry the atomic batch";
        }
        const std::string err_code =
            trigger ? trigger->code : std::string(error_codes::COMMAND_EXECUTION_ERROR);

        BatchResult batch =
            make_atomic_batch(std::move(completed), rolled_back, std::move(not_rolled_back));
        batch.success = false;
        batch.confidence = 0;
        batch.reasoning = reasoning;
        batch.error = create_error(
            err_code, reasoning,
            {.suggestion = suggestion, .retryable = retryable, .details = std::move(details)});
        return batch;
    }
    std::vector<std::optional<BatchCommandResult>> results(commands.size());
    std::atomic<bool> stopped{false};
    std::atomic<bool> timed_out{false};
    std::atomic<bool> cancelled{false};
    std::atomic<std::size_t> next_index{0};
    std::mutex results_mutex;

    const auto run_command = [&](const BatchCommand& command, std::size_t index) -> CommandResult {
        if (context.cancellation.is_cancelled()) {
            cancelled = true;
            return failure(cancelled_error);
        }
        if (deadline && clock->steady_ms() >= *deadline) {
            timed_out = true;
            return failure(timeout_error);
        }
        CancellationSource cancellation(context.cancellation, deadline, clock);
        CommandContext command_context = context;
        command_context.cancellation = cancellation.token();
        auto item_trace = detail::new_trace_id();
        if (!item_trace) {
            return failure(
                create_error(error_codes::COMMAND_EXECUTION_ERROR,
                             "Cannot draw a trace id: the secure random source failed",
                             {.suggestion = "The system random source failed; try again later",
                              .retryable = true}));
        }
        command_context.trace_id = std::move(*item_trace);
        // Each item runs under the key derived from the request's (spec/idempotency.md, K4).
        detail::derive_item_idempotency_key(context, command_context, IdempotencyRequestKind::batch,
                                            index);
        const Json input = command.input.value_or(Json());
        CommandResult result =
            settle(execute, command.command, input, command_context, options.dev_mode);
        // A command still running at the deadline times out, as if TypeScript's race had fired.
        if (deadline && clock->steady_ms() >= *deadline) {
            timed_out = true;
            cancellation.cancel();
            return failure(timeout_error);
        }
        return result;
    };

    const auto worker = [&](std::size_t) {
        while (!stopped && !timed_out && !cancelled) {
            if (context.cancellation.is_cancelled()) {
                cancelled = true;
                return;
            }
            const std::size_t index = next_index++;
            if (index >= commands.size()) {
                return;
            }
            const auto& command = commands[index];
            const double command_start = clock->steady_ms();
            CommandResult result = run_command(command, index);
            const bool failed = !result.success;
            BatchCommandResult entry{command.id.value_or("cmd-" + std::to_string(index)),
                                     static_cast<std::int64_t>(index), command.command,
                                     std::move(result),
                                     detail::round2(clock->steady_ms() - command_start)};
            {
                const std::lock_guard lock(results_mutex);
                results[index] = std::move(entry);
            }
            if (failed && batch_options.stop_on_error.value_or(false)) {
                stopped = true;
            }
        }
    };

    const auto workers =
        static_cast<std::size_t>((std::min)(batch_options.parallelism.value_or(1),
                                            static_cast<std::int64_t>(commands.size())));
    std::shared_ptr<TaskRunner> runner =
        options.runner ? options.runner : std::make_shared<InlineTaskRunner>();
    runner->run_all(workers, worker);

    std::vector<BatchCommandResult> completed;
    completed.reserve(commands.size());
    for (std::size_t index = 0; index < commands.size(); ++index) {
        if (results[index]) {
            completed.push_back(std::move(*results[index]));
            continue;
        }
        completed.push_back({commands[index].id.value_or("cmd-" + std::to_string(index)),
                             static_cast<std::int64_t>(index), commands[index].command,
                             failure(timed_out   ? timeout_error
                                     : cancelled ? cancelled_error
                                                 : skipped_error),
                             0});
    }

    const double total_ms = clock->steady_ms() - start;
    ResultMetadata metadata;
    metadata.trace_id = batch_trace;
    const auto count = static_cast<double>(completed.size());
    return create_batch_result(std::move(completed),
                               {.total_ms = detail::round2(total_ms),
                                .average_ms = detail::round2(total_ms / count),
                                .started_at = started_at,
                                .completed_at = wire::iso8601_utc(clock->wall_ms())},
                               std::move(metadata));
}

} // namespace v0_3
} // namespace afd
