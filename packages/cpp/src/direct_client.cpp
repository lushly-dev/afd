#include "afd/direct_client.hpp"

#include "afd/similarity.hpp"

#include <algorithm>
#include <array>
#include <cmath>

#include "detail/call_state.hpp"
#include "detail/caller_allow.hpp"
#include "detail/direct_approval.hpp"
#include "detail/exceptions.hpp"
#include "detail/idempotency.hpp"
#include "detail/json_io.hpp"
#include "detail/output_budget.hpp"
#include "detail/random_unit.hpp"

namespace afd {
inline namespace v0_3 {
namespace {

// "trace-<ms>-<7 base-36 characters>", as TypeScript's generateTraceId.
std::string generate_trace_id(const Clock& clock, RandomSource& random) {
    constexpr char digits[] = "0123456789abcdefghijklmnopqrstuvwxyz";
    std::string suffix;
    for (int i = 0; i < 7; ++i) {
        suffix.push_back(digits[detail::random_index(random.next(), 36)]);
    }
    return "trace-" + std::to_string(clock.wall_ms()) + "-" + suffix;
}

CommandResult unknown_tool_failure(std::string_view name,
                                   const std::vector<std::string>& available) {
    const auto suggestions = find_similar_tools(name, available);
    const std::optional<std::string> hint =
        suggestions.empty()
            ? std::nullopt
            : std::optional<std::string>("Did you mean '" + suggestions.front() + "'?");
    const std::string message = "Tool '" + truncate_name(name) + "' not found in registry";

    Json data = {{"error", "UNKNOWN_TOOL"},
                 {"message", message},
                 {"requested_tool", std::string(name)},
                 {"available_tools", available},
                 {"suggestions", suggestions},
                 {"hint", hint ? Json(*hint) : Json(nullptr)}};
    CommandResult result = failure(create_error(
        error_codes::UNKNOWN_TOOL, message,
        {.suggestion = hint.value_or("Call one of the commands returned by list_command_names()"),
         .retryable = false}));
    result.data = std::move(data);
    return result;
}

} // namespace

DirectClient::DirectClient(std::shared_ptr<const CommandRegistry> registry,
                           DirectClientOptions options)
    : registry_(std::move(registry)), options_(std::move(options)),
      caller_allow_(options_.allow ? std::make_shared<const detail::CallerAllow>(
                                         detail::CallerAllow{.allows = options_.allow})
                                   : nullptr),
      default_call_state_(std::make_shared<detail::CallState>(
          detail::CallState{.direct_call = true, .caller_allow = caller_allow_})),
      configured_clock_(options_.clock != nullptr), configured_random_(options_.random != nullptr) {
    if (!options_.clock) {
        options_.clock = std::make_shared<SystemClock>();
    }
    if (!options_.random) {
        options_.random = std::make_shared<SystemRandom>();
    }
}

bool DirectClient::is_allowed(std::string_view name) const {
    return !options_.allow || options_.allow(name);
}

std::vector<std::string> DirectClient::list_command_names() const {
    if (options_.surface == Interface::apps) {
        return {};
    }
    std::vector<std::string> names;
    for (const auto& command : registry_->list_by_exposure(options_.surface)) {
        if (is_allowed(command->definition.name)) {
            names.push_back(command->definition.name);
        }
    }
    return names;
}

bool DirectClient::has_command(std::string_view name) const {
    if (options_.surface == Interface::apps) {
        return false;
    }
    const auto command = registry_->get(name);
    return command && is_exposed_to(command->definition.expose, options_.surface) &&
           is_allowed(name);
}

CommandResult DirectClient::call(std::string_view name, const Json& args,
                                 CommandContext context) const {
    // App-to-app calls (`spec/app-calls.md`) go directly through
    // CommandRegistry::execute, never DirectClient (whose allow, UNKNOWN_TOOL and client
    // middleware would answer before call_grant).
    if (options_.surface == Interface::apps || context.surface == Interface::apps) {
        return failure(call_not_granted());
    }
    // 1. The client's own allow-list.
    if (!is_allowed(name)) {
        return failure(
            create_error(error_codes::COMMAND_NOT_ALLOWED,
                         "Command '" + truncate_name(name) + "' is not allowed for this client",
                         {.suggestion = "Call one of the commands returned by list_command_names()",
                          .retryable = false}));
    }
    // 2. Unknown to this client (unregistered, or not exposed to its surface).
    const auto command = registry_->get(name);
    if (!command || !is_exposed_to(command->definition.expose, options_.surface)) {
        return unknown_tool_failure(name, list_command_names());
    }
    // Pin the checked command name through the retained RegisteredCommand so a middleware or
    // callback cannot mutate or invalidate the caller's `std::string_view` before dispatch.
    const std::string& command_name = command->definition.name;

    // Public callers cannot supply approval authority, including a copied private marker.
    context.approval.reset();
    const bool track_direct_approval = options_.on_approval_needed ||
                                       !options_.middleware.empty() ||
                                       registry_->has_approval_middleware();
    std::shared_ptr<detail::DirectApprovalState> direct_approval;
    if (track_direct_approval) {
        direct_approval = std::make_shared<detail::DirectApprovalState>();
    }
    struct DisposeOptionalDirectApproval {
        std::shared_ptr<detail::DirectApprovalState> state;
        ~DisposeOptionalDirectApproval() {
            if (state) {
                state->dispose();
            }
        }
    } const cleanup{direct_approval};
    if (context.call_state || direct_approval) {
        detail::CallState& call_state = detail::mutate_call_state(context);
        call_state.direct_call = true;
        call_state.mcp_approval_relay.reset();
        call_state.up_front_approval.reset();
        call_state.approver_call.reset();
        call_state.output_budget_meta_ask.reset();
        // The registry records the command each call runs; one a caller's context carries from
        // another call is not this call's, so client middleware (a journal) reads none.
        call_state.approval_admission.reset();
        call_state.idempotency_note.reset();
        call_state.direct_approval = direct_approval;
        // The registry names only commands this client's allow list admits (spec/recovery.md, rule
        // 2).
        call_state.caller_allow = caller_allow_;
    } else {
        // Zero-allocation fast path: share the immutable template carrying `direct_call = true`
        // and `caller_allow_`, so nested registries still recognize a direct call while plain
        // calls allocate nothing.
        context.call_state = default_call_state_;
    }

    // 3. Context.
    if (!context.trace_id || context.trace_id->empty()) {
        context.trace_id = generate_trace_id(*options_.clock, *options_.random);
    }
    if (!context.actor) {
        context.actor = options_.actor;
    }
    if (!context.clock && configured_clock_) {
        context.clock = options_.clock;
    }
    if (!context.random && configured_random_) {
        context.random = options_.random;
    }
    context.surface = options_.surface;
    if (options_.source) {
        context.extra["source"] = *options_.source;
    }
    // Validate the output-budget ask and populate context.output_budget before client middleware
    // can observe or short-circuit the call (spec/output-budgets.md, B2-B4), while keeping
    // COMMAND_NOT_IN_CONTEXT ahead of validation when the active context blocks the command.
    const auto& contexts = command->definition.contexts;
    const bool in_context =
        !context.active_context || context.active_context->empty() || contexts.empty() ||
        std::find(contexts.begin(), contexts.end(), *context.active_context) != contexts.end();
    if (in_context) {
        if (auto invalid = detail::apply_output_budget(command->definition, context)) {
            return std::move(*invalid);
        }
    }

    // 4. Timeout: a deadline on the cancellation token, and a TIMEOUT result for a late finish.
    // The deadline token keeps the caller's token as its parent, so cancelling the caller (or a
    // pipeline's deadline) still reaches the handler, as with TypeScript's `AbortSignal.any`.
    // Snapshot the requested duration before dispatch and mark `deadline_armed` so the registry
    // does not stack a second later deadline on top.
    const std::optional<double> requested_timeout = context.timeout_ms;
    const std::optional<double> timeout =
        requested_timeout && std::isfinite(*requested_timeout) && *requested_timeout > 0
            ? std::optional<double>(
                  (std::min)(std::ceil(*requested_timeout), detail::max_timeout_ms))
            : std::nullopt;
    const double reported_timeout_ms = timeout ? *requested_timeout : 0.0;
    std::optional<CancellationSource> deadline;
    std::shared_ptr<detail::IdempotencyNote> note;
    if (timeout) {
        deadline.emplace(context.cancellation, options_.clock->steady_ms() + *timeout,
                         options_.clock);
        context.cancellation = deadline->token();
        detail::CallState& call_state = detail::mutate_call_state(context);
        call_state.deadline_armed = true;
        // Where the registry notes that the idempotency step reserved the key, for this deadline's
        // TIMEOUT (spec/idempotency.md, R3).
        note = std::make_shared<detail::IdempotencyNote>();
        call_state.idempotency_note = note;
    }

    // 5. Client middleware around the registry.
    const auto invoke_once = [&]() -> CommandResult {
        if (options_.middleware.empty()) {
            return registry_->execute(command_name, args, context);
        }
        struct ClientChainFrame {
            const std::vector<CommandMiddleware>& middleware;
            std::string_view command_name;
            const Json& args;
            CommandContext& context;
            const CommandRegistry& registry;
            const Next* slots = nullptr;
        };
        struct ClientStepLink {
            const ClientChainFrame* frame;
            std::size_t index;
            CommandResult operator()() const {
                if (index == frame->middleware.size()) {
                    return frame->registry.execute(frame->command_name, frame->args,
                                                   frame->context);
                }
                return frame->middleware[index](frame->command_name, frame->args, frame->context,
                                                frame->slots[index + 1]);
            }
        };
        constexpr std::size_t inline_capacity = 8;
        std::array<Next, inline_capacity> inline_chain;
        std::vector<Next> heap_chain;
        const std::size_t slot_count = options_.middleware.size() + 1;
        Next* slots = inline_chain.data();
        if (slot_count > inline_capacity) {
            heap_chain.resize(slot_count);
            slots = heap_chain.data();
        }
        const ClientChainFrame frame{options_.middleware, command_name, args, context,
                                     *registry_,          slots};
        for (std::size_t i = 0; i < slot_count; ++i) {
            slots[i] = ClientStepLink{&frame, i};
        }
        return slots[0]();
    };

    CommandResult result;
#if AFD_HAS_EXCEPTIONS
    try {
        result = invoke_once();
    } catch (const std::exception& error) {
        if (deadline && deadline->token().deadline_passed()) {
            return detail::command_timed_out(command_name, reported_timeout_ms,
                                             note && note->step_acted.load());
        }
        return execution_failure(error.what());
    } catch (...) {
        if (deadline && deadline->token().deadline_passed()) {
            return detail::command_timed_out(command_name, reported_timeout_ms,
                                             note && note->step_acted.load());
        }
        return execution_failure("unknown exception");
    }
#else
    result = invoke_once();
#endif

    result = detail::public_approval_result(std::move(result));
    std::optional<detail::DirectApprovalHold> pending;
    if (direct_approval) {
        std::lock_guard lock(direct_approval->mutex);
        pending = direct_approval->hold;
    }
    if (!result.success && result.error && result.error->code == "APPROVAL_REQUIRED" && pending &&
        options_.on_approval_needed && !context.cancellation.is_cancelled()) {
        bool approved = false;
        bool answered = false;
#if AFD_HAS_EXCEPTIONS
        try {
#endif
            approved = options_.on_approval_needed(
                DirectApprovalRequest{.command = command_name,
                                      .input = args,
                                      .summary = pending->summary,
                                      .expires_at = pending->expires_at,
                                      .reason = pending->reason,
                                      .cancellation = context.cancellation,
                                      .approval_id = pending->approval_id});
            answered = true;
#if AFD_HAS_EXCEPTIONS
        } catch (...) {
            approved = false;
        }
#endif
        if (answered && !approved && result.error) {
            // The hook declined: no step makes this call succeed (spec/recovery.md), and the prose
            // says the same (rule 1), as the approval middleware words a decline.
            result.error->suggestion = "Do not run this again without asking the user first; the "
                                       "user chose not to approve it.";
            result.error->recovery = Recovery{.kind = RecoveryKind::stop};
        }
        if (approved && !context.cancellation.is_cancelled()) {
            {
                std::lock_guard lock(direct_approval->mutex);
                direct_approval->evidence = pending->token;
                direct_approval->hold.reset();
            }
#if AFD_HAS_EXCEPTIONS
            try {
                result = invoke_once();
            } catch (...) {
                result = execution_failure("approval retry failed");
            }
#else
            result = invoke_once();
#endif
            result = detail::public_approval_result(std::move(result));
        }
    }

    // Only this call's own deadline is a TIMEOUT; a cancelled caller gets the handler's result.
    if (deadline && deadline->token().deadline_passed()) {
        return detail::command_timed_out(command_name, reported_timeout_ms,
                                         note && note->step_acted.load());
    }
    return result;
}

PipelineResult DirectClient::pipe(const PipelineRequest& request, CommandContext context) const {
    if (!context.trace_id || context.trace_id->empty()) {
        context.trace_id = generate_trace_id(*options_.clock, *options_.random);
    }
    const std::string trace = *context.trace_id;
    std::size_t step = 0;
    const CommandExecutor execute = [&](std::string_view name, const Json& input,
                                        CommandContext& step_context) {
        CommandContext call_context = step_context;
        call_context.trace_id = trace + "-step-" + std::to_string(step++);
        return call(name, input, std::move(call_context));
    };
    return execute_pipeline(request, execute, context,
                            {.clock = options_.clock, .random = options_.random});
}

PipelineResult DirectClient::pipe(const Json& request, CommandContext context) const {
    if (!context.trace_id || context.trace_id->empty()) {
        context.trace_id = generate_trace_id(*options_.clock, *options_.random);
    }
    const std::string trace = *context.trace_id;
    std::size_t step = 0;
    const CommandExecutor execute = [&](std::string_view name, const Json& input,
                                        CommandContext& step_context) {
        CommandContext call_context = step_context;
        call_context.trace_id = trace + "-step-" + std::to_string(step++);
        return call(name, input, std::move(call_context));
    };
    return execute_pipeline(request, execute, context,
                            {.clock = options_.clock, .random = options_.random});
}

} // namespace v0_3
} // namespace afd
