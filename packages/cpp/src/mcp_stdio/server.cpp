#include "afd/actor.hpp"
#include "afd/approval.hpp"
#include "afd/batch.hpp"
#include "afd/contract.hpp"
#include "afd/errors.hpp"
#include "afd/mcp.hpp"
#include "afd/mcp_stdio.hpp"
#include "afd/middleware.hpp"
#include "afd/pipeline.hpp"
#include "afd/registry.hpp"
#include "afd/result.hpp"
#include "afd/similarity.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <istream>
#include <mutex>
#include <ostream>
#include <random>
#include <set>
#include <thread>
#include <utility>

#include "detail/approval_relay.hpp"
#include "detail/approver_call.hpp"
#include "detail/call_state.hpp"
#include "detail/canonical_json.hpp"
#include "detail/context_fields.hpp"
#include "detail/dispatch_id.hpp"
#include "detail/exceptions.hpp"
#include "detail/hmac.hpp"
#include "detail/idempotency.hpp"
#include "detail/json_io.hpp"
#include "detail/listing.hpp"
#include "detail/output_budget.hpp"
#include "detail/sha256.hpp"
#include "mcp_stdio/resources.hpp"
#include "mcp_stdio/server_helpers.hpp"
#include "mcp_stdio/subscriptions.hpp"
#include "tools.hpp"

namespace afd::inline v0_3::mcp {
namespace {

using namespace detail_helpers;

// initialize-era versions, newest first. A client's requested version is echoed when supported;
// otherwise the newest.
constexpr std::array<std::string_view, 4> legacy_versions{"2025-11-25", "2025-06-18", "2025-03-26",
                                                          "2024-11-05"};
// The first initialize-era version whose elicitation request carries `mode`.
constexpr std::string_view elicitation_mode_version = "2025-11-25";

// The stateless revision: every request carries its version in _meta, there is no initialize.
constexpr std::string_view modern_version = "2026-07-28";
constexpr std::string_view protocol_version_key = "io.modelcontextprotocol/protocolVersion";
constexpr std::string_view client_capabilities_key = "io.modelcontextprotocol/clientCapabilities";
constexpr std::string_view server_info_key = "io.modelcontextprotocol/serverInfo";
constexpr int unsupported_protocol_version = -32022;
constexpr std::int64_t tools_list_ttl_ms = 300000;

// How long a `requestState` stays valid, and how long an answer counts from when its question
// was asked, however many rounds carry it.
constexpr std::int64_t answer_ttl_ms = 600000;
// Labels the state's associated data, so a state of another layout never verifies.
constexpr std::string_view state_binding_version = "afd.cpp.mcp-state.v1";
// Elicitation rounds one 2025 call may take in band: a confirmation, then an approval, and room
// to ask again once.
constexpr int max_in_band_rounds = 4;
constexpr std::size_t min_state_secret_bytes = 32;
// The ids of the server's own elicitation requests on a 2025 connection.
constexpr std::string_view elicitation_id_prefix = "afd-elicitation-";

/// The answers one `tools/call` carries: the questions asked last round (`pending`), those
/// accepted in earlier rounds (`accepted`), and the client's responses to the pending ones.
struct Round {
    Json pending = Json::array();
    Json accepted = Json::array();
    Json responses = Json::object();
};

/// Whether `entry` is a question of kind `kind` whose answer still counts at `now`.
bool live(const Json& entry, std::string_view kind, std::int64_t now) {
    return entry.is_object() && string_member(entry, "k") == kind && entry.contains("t") &&
           entry["t"].is_number_integer() && now < entry["t"].get<std::int64_t>() + answer_ttl_ms;
}

/// The action of the client's response to `key`: `accept` only with `field: true`.
enum class Response { missing, accept, decline };

Response response_to(const Round& round, std::string_view key, std::string_view field) {
    const auto found = round.responses.find(std::string(key));
    if (found == round.responses.end() || !found->is_object()) {
        return Response::missing;
    }
    if (string_member(*found, "action") == "accept" &&
        is_true(object_member(*found, "content"), field)) {
        return Response::accept;
    }
    return Response::decline;
}

/// Outcome of one attempt at a call: a result, or the next question.
struct Attempt {
    std::optional<Json> complete;
    std::optional<Json> input_required;
};

/// The definition of a registered command, sharing its ownership.
std::shared_ptr<const CommandDefinition>
definition_of(const std::shared_ptr<const RegisteredCommand>& command) {
    return {command, &command->definition};
}

} // namespace

struct StdioServer::State {
    const CommandRegistry& registry;
    StdioServerOptions options;
    std::shared_ptr<const IsCommandListed> listing_filter =
        options.is_command_listed
            ? std::make_shared<const IsCommandListed>(std::move(options.is_command_listed))
            : nullptr;
    std::string key;
    // The 2025 connection: set by initialize.
    bool initialized = false;
    std::string legacy_version{legacy_versions.front()};
    Json legacy_capabilities = Json::object();
    // The 2025 connection's context stack (contexts configured).
    std::shared_ptr<ContextStack> session = std::make_shared<ContextStack>();
    // Validated opt-in resources and Agent Skills catalog (R1-R6, S1-S7).
    surface::ResourceService resource_service;
    // Opt-in MCP resource subscriptions hub (`spec/resource-subscriptions.md`, RS1-RS5).
    surface::SubscriptionHub subscriptions;
    // Whether the caller explicitly supplied `options.clock` (if not, leave `context.clock` unset
    // so the registry's own clock applies).
    bool configured_clock = false;
    // This connection, which tells apart a caller with no identity of its own (S3).
    std::shared_ptr<const detail::IdempotencyConnection> connection =
        detail::new_idempotency_connection();

    State(const CommandRegistry& source, StdioServerOptions settings, std::string secret,
          surface::ResourceService resources,
          std::optional<ResourceSubscriptionConfig> subscription_config,
          std::vector<CompiledSchema> context_schemas, bool has_configured_clock)
        : registry(source), options(std::move(settings)), key(std::move(secret)),
          resource_service(std::move(resources)),
          subscriptions(std::move(subscription_config),
                        Json{{"name", options.name}, {"version", options.version}},
                        options.on_error, source.context_fields(), std::move(context_schemas)),
          configured_clock(has_configured_clock) {}

    [[nodiscard]] std::int64_t now() const { return options.clock->wall_ms(); }

    [[nodiscard]] Json server_info() const {
        return {{"name", options.name}, {"version", options.version}};
    }

    /// A modern (2026-07-28) result: `resultType` and the server's identity in `_meta`.
    [[nodiscard]] Json modern_result(Json result) const {
        if (!result.contains("resultType")) {
            result["resultType"] = "complete";
        }
        result["_meta"][std::string(server_info_key)] = server_info();
        return result;
    }

    [[nodiscard]] std::int64_t ttl_ms() const {
        // With contexts the individual and grouped lists vary by context, which clients leave out
        // of their cache key; the lazy (#533) and hybrid (H6) lists do not.
        const bool varies =
            !options.contexts.empty() && (options.tool_strategy == ToolStrategy::individual ||
                                          options.tool_strategy == ToolStrategy::grouped);
        return options.tools_list_ttl_ms.value_or(varies ? 0 : tools_list_ttl_ms);
    }

    /// Cache TTL for resources and skills results (spec/mcp-resources.md, R3): contexts do not
    /// lower it to 0 because resources and skills never vary by AFD context.
    [[nodiscard]] std::int64_t resources_ttl_ms() const {
        return options.tools_list_ttl_ms.value_or(tools_list_ttl_ms);
    }

    [[nodiscard]] Json server_capabilities() const {
        Json caps{{"tools", {{"listChanged", false}}}};
        if (resource_service.has_resources()) {
            if (subscriptions.enabled()) {
                caps["resources"] = Json{{"subscribe", true}, {"listChanged", false}};
            } else {
                caps["resources"] = Json::object();
            }
        }
        if (resource_service.has_skills()) {
            Json ext = Json::object();
            if (resource_service.has_directory_read()) {
                ext["directoryRead"] = true;
            }
            caps["extensions"] = Json{{std::string(skills_extension_id), std::move(ext)}};
        }
        return caps;
    }

    [[nodiscard]] std::string default_instructions() const {
        std::string text = options.name +
                           " is an AFD server. Every tool returns a CommandResult as JSON text: "
                           "{ success, data, error: { code, message, suggestion, recovery } }; "
                           "follow error.suggestion to recover. When error.recovery is present, "
                           "it is the same step in a form a program can follow.";
        switch (options.tool_strategy) {
        case ToolStrategy::hybrid:
            text += " The command tools listed are the common ones. Call afd-discover to find "
                    "others, afd-detail for a schema, and afd-call to run one.";
            break;
        case ToolStrategy::lazy:
            text += " Call afd-discover to find commands, afd-detail for a command schema, and "
                    "afd-call to run one.";
            break;
        case ToolStrategy::grouped:
            text += " Each tool groups related commands: pass { action, params }. afd-detail "
                    "returns a command schema; afd-call runs any command by name.";
            break;
        case ToolStrategy::individual:
            text += " Each command is its own tool; afd-call also runs any command by name.";
            break;
        }
        text += " Use afd-batch for several independent commands and afd-pipe to chain them.";
        // With the bootstrap commands (afd::register_bootstrap_commands), as Rust: all three
        // registered and exposed to MCP.
        const bool bootstrap = std::all_of(
            std::begin(afd_bootstrap_command_names), std::end(afd_bootstrap_command_names),
            [this](std::string_view name) {
                const auto command = registry.get(name);
                return command && is_exposed_to(command->definition.expose, Interface::mcp);
            });
        if (bootstrap) {
            text += " afd-help, afd-docs and afd-schema describe this server.";
        }
        if (!options.contexts.empty()) {
            text += " Commands are scoped by context (afd-context-list lists them). Send _meta[\"" +
                    std::string(context_meta_key) +
                    "\"] with a context name on tools/list and tools/call to work in that context.";
        }
        return text;
    }

    /// The context scope of one request: a 2025 connection's stack, or the context a 2026-07-28
    /// request names in `_meta`. Unset without contexts; an error message for a context the
    /// server does not configure.
    [[nodiscard]] Expected<std::shared_ptr<const ContextScope>>
    request_scope(const RequestInfo& info) const {
        if (options.contexts.empty()) {
            return std::shared_ptr<const ContextScope>();
        }
        if (!info.modern) {
            return std::make_shared<const ContextScope>(ContextScope{.session = session});
        }
        const auto requested = info.meta.find(std::string(context_meta_key));
        if (requested == info.meta.end()) {
            return std::make_shared<const ContextScope>();
        }
        if (requested->is_string()) {
            const auto& name = requested->get_ref<const std::string&>();
            for (const auto& config : options.contexts) {
                if (config.name == name) {
                    return std::make_shared<const ContextScope>(ContextScope{.request = name});
                }
            }
        }
        return unexpected("Unknown context in _meta[\"" + std::string(context_meta_key) + "\"]");
    }

    [[nodiscard]] std::string known_contexts() const {
        std::string names;
        for (const auto& config : options.contexts) {
            names += (names.empty() ? "" : ", ") + config.name;
        }
        return names;
    }

    [[nodiscard]] Json server_contract() const {
        std::map<std::string, std::string, std::less<>> active;
        auto add = [&](std::string_view id) {
            if (const auto ver = supported_profile_version(id)) {
                active.insert_or_assign(std::string(id), std::string(*ver));
            }
        };
        add("app-calls");
        add("atomic-batch");
        add("output-budgets");
        add("streaming");
        if (registry.has_approval_middleware()) {
            add("approvals");
        }
        if (registry.has_idempotency()) {
            add("idempotency");
        }
        if (registry.has_journal_middleware()) {
            add("journal");
        }
        if (resource_service.has_resources() || resource_service.has_skills()) {
            add("resources-and-skills");
        }
        if (subscriptions.enabled()) {
            add("resource-subscriptions");
        }
        return build_server_contract(active);
    }

    [[nodiscard]] Json discover_result() const {
        return {{"resultType", "complete"},
                {"supportedVersions", Json::array({std::string(modern_version)})},
                {"capabilities", server_capabilities()},
                {"_meta",
                 {{std::string(server_info_key), server_info()},
                  {std::string(contract_meta_key), server_contract()}}},
                {"instructions", options.instructions.value_or(default_instructions())},
                {"ttlMs", ttl_ms()},
                {"cacheScope", "public"}};
    }

    Json initialize_result(const Json& params) {
        std::string version(legacy_versions.front());
        if (params.is_object()) {
            if (const auto requested = params.find("protocolVersion");
                requested != params.end() && requested->is_string()) {
                for (const auto supported : legacy_versions) {
                    if (requested->get_ref<const std::string&>() == supported) {
                        version = std::string(supported);
                    }
                }
            }
        }
        initialized = true;
        legacy_version = version;
        legacy_capabilities = object_member(params, "capabilities");
        return {{"protocolVersion", version},
                {"capabilities", server_capabilities()},
                {"serverInfo", server_info()},
                {"_meta", {{std::string(contract_meta_key), server_contract()}}}};
    }

    /// Whether `command` is available in `active` (every command is with none active).
    static bool in_context(const CommandDefinition& command,
                           const std::optional<std::string>& active) {
        return !active || command.contexts.empty() ||
               std::find(command.contexts.begin(), command.contexts.end(), *active) !=
                   command.contexts.end();
    }

    /// Whether a command's tool advertises the `confirm` acknowledgement.
    [[nodiscard]] bool accepts_confirm(const CommandDefinition& command) const {
        return options.confirmations == ConfirmationMode::enforce && command.confirm_prompt &&
               !advertises_confirm_input(command);
    }

    /// The command tool of `command`, as the individual strategy lists it.
    [[nodiscard]] Json command_tool(const CommandDefinition& command) const {
        Json tool = command_to_mcp_tool(command);
        if (accepts_confirm(command)) {
            Json& schema = tool["inputSchema"];
            if (!schema.is_object()) {
                schema = Json{{"type", "object"}};
            }
            if (!schema.contains("properties") || !schema["properties"].is_object()) {
                schema["properties"] = Json::object();
            }
            schema["properties"]["confirm"] = confirm_property();
        }
        if (options.advertise_output_schema && command.output_schema) {
            tool["outputSchema"] = command_result_output_schema(*command.output_schema);
        }
        return tool;
    }

    /// The commands exposed to MCP and available in `active`, in registration order.
    [[nodiscard]] std::vector<std::shared_ptr<const RegisteredCommand>>
    callable(const std::optional<std::string>& active, const CommandContext& context) const {
        std::vector<std::shared_ptr<const RegisteredCommand>> commands;
        for (auto& command : detail::listed_commands(registry, context)) {
            if (in_context(command->definition, active)) {
                commands.push_back(std::move(command));
            }
        }
        return commands;
    }

    /// `commands` with their command tools. The definitions stay owned by `commands`.
    [[nodiscard]] std::vector<surface::Listed>
    listed(const std::vector<std::shared_ptr<const RegisteredCommand>>& commands) const {
        std::vector<surface::Listed> out;
        for (const auto& command : commands) {
            out.push_back({.command = &command->definition,
                           .tool = command_tool(command->definition),
                           .accepts_confirm = accepts_confirm(command->definition)});
        }
        return out;
    }

    /// The grouped tool name of `command`.
    [[nodiscard]] std::string group_of(const CommandDefinition& command) const {
        if (options.group_by) {
            auto group = options.group_by(command);
            return group && !group->empty() ? *group : std::string("general");
        }
        return surface::default_command_group(command);
    }

    [[nodiscard]] Json tools(const std::optional<std::string>& active,
                             const CommandContext& context) const {
        // Every strategy lists the five meta-tools first, in the hybrid order (#533).
        Json tools = Json::array();
        for (const auto* name :
             {"afd-discover", "afd-detail", "afd-call", "afd-batch", "afd-pipe"}) {
            tools.push_back(surface::meta_tool(name));
        }
        // Lazy and hybrid: then the context tools when contexts are configured, in every
        // context; hybrid then lists its first-class tools in configured order (H3, H4).
        if (options.tool_strategy == ToolStrategy::lazy ||
            options.tool_strategy == ToolStrategy::hybrid) {
            for (const auto& command : surface::strategy_commands(registry, options, context))
                tools.push_back(command_tool(command->definition));
            return tools;
        }
        const auto commands = callable(active, context);
        const auto entries = listed(commands);
        if (options.tool_strategy == ToolStrategy::individual) {
            for (const auto& entry : entries) {
                tools.push_back(entry.tool);
            }
            return tools;
        }
        surface::append_groups(tools, entries, [&](const auto& command) {
            // Group by the original prerequisites, even when the description omits some.
            const auto original =
                listing_filter && options.group_by ? registry.get(command.name) : nullptr;
            return group_of(original ? original->definition : command);
        });
        return tools;
    }

    // --- requestState -------------------------------------------------------------------------

    /// The state's associated data: the layout, the caller and the call, as exact canonical JSON,
    /// or `std::nullopt` when the call holds an unbindable number.
    static std::optional<std::string> state_binding(const CommandContext& context,
                                                    std::string_view command, const Json& input) {
        return detail::canonical_json_optional(
            detail::state_binding_array(state_binding_version, context, command, input));
    }

    [[nodiscard]] std::string state_mac(std::string_view payload, std::string_view binding) const {
        std::string data(state_binding_version);
        data.push_back('\0');
        data.append(payload);
        data.push_back('\0');
        data.append(binding);
        return detail::base64url_encode(detail::hmac_sha256(key, data));
    }

    [[nodiscard]] std::string seal(const Json& payload, std::string_view binding) const {
        const std::string encoded = detail::base64url_encode(wire::serialize(payload));
        return encoded + "." + state_mac(encoded, binding);
    }

    /// The payload of `state` when it verifies for `binding` and has not expired; otherwise
    /// nothing, and the server asks again.
    [[nodiscard]] std::optional<Json> open(std::string_view state, std::string_view binding) const {
        const auto dot = state.find('.');
        if (dot == std::string_view::npos || state.size() > 65536) {
            return std::nullopt;
        }
        const std::string_view encoded = state.substr(0, dot);
        if (!detail::constant_time_equal(state.substr(dot + 1), state_mac(encoded, binding))) {
            return std::nullopt;
        }
        const auto decoded = detail::base64url_decode(encoded);
        if (!decoded) {
            return std::nullopt;
        }
        auto parsed = parse_bounded(*decoded, {.max_depth = 8, .max_bytes = 65536});
        if (!parsed || !parsed->is_object() || !parsed->contains("x") ||
            !(*parsed)["x"].is_number_integer() || now() >= (*parsed)["x"].get<std::int64_t>()) {
            return std::nullopt;
        }
        return std::move(*parsed);
    }

    /// The round a modern retry carries: its state's questions, and the client's responses.
    [[nodiscard]] Round modern_round(const Json& params,
                                     const std::optional<std::string>& binding) const {
        Round round;
        if (!params.is_object() || !binding) {
            return round;
        }
        const auto state = params.find("requestState");
        if (state == params.end() || !state->is_string()) {
            return round;
        }
        const auto payload = open(state->get_ref<const std::string&>(), *binding);
        if (!payload) {
            return round;
        }
        if (payload->contains("p") && (*payload)["p"].is_array()) {
            round.pending = (*payload)["p"];
        }
        if (payload->contains("a") && (*payload)["a"].is_array()) {
            round.accepted = (*payload)["a"];
        }
        round.responses = object_member(params, "inputResponses");
        return round;
    }

    /// An `input_required` result that asks one question, with the state for the retry.
    [[nodiscard]] Json input_required(std::string_view key_name, std::string message,
                                      Json requested_schema, Json question, const Json& accepted,
                                      std::string_view binding) const {
        return input_required_all(key_name, std::move(message), std::move(requested_schema),
                                  Json::array({std::move(question)}), accepted, binding);
    }

    /// An `input_required` result that asks `questions` with one form: one answer covers them all.
    [[nodiscard]] Json input_required_all(std::string_view key_name, std::string message,
                                          Json requested_schema, Json questions,
                                          const Json& accepted, std::string_view binding) const {
        const std::int64_t asked = now();
        for (auto& question : questions) {
            question["t"] = asked;
        }
        Json kept = Json::array();
        for (const auto& entry : accepted) {
            if (entry.is_object() && entry.contains("t") && entry["t"].is_number_integer() &&
                asked < entry["t"].get<std::int64_t>() + answer_ttl_ms) {
                kept.push_back(entry);
            }
        }
        const Json payload{
            {"p", std::move(questions)}, {"a", std::move(kept)}, {"x", asked + answer_ttl_ms}};
        return {{"resultType", "input_required"},
                {"inputRequests",
                 {{std::string(key_name),
                   {{"method", "elicitation/create"},
                    {"params",
                     {{"mode", "form"},
                      {"message", std::move(message)},
                      {"requestedSchema", std::move(requested_schema)}}}}}}},
                {"requestState", seal(payload, binding)}};
    }

    // --- tools/call ---------------------------------------------------------------------------

    CommandContext call_context(const RequestInfo& info, const CancellationToken& cancellation,
                                const std::shared_ptr<const ContextScope>& scope) {
        CommandContext context;
        context.surface = Interface::mcp;
        context.actor = Actor{.kind = ActorKind::agent};
        // `context.approval` stays unset: approval evidence comes only from trusted surface code.
        if (!detail::ensure_trace_id(context.trace_id))
            return context;
        context.cancellation = cancellation;
        if (configured_clock)
            context.clock = options.clock;
        if (options.context_hook)
            options.context_hook(context, info);
        if (!detail::ensure_trace_id(context.trace_id))
            return context;
        // The idempotency key from `_meta` unless the hook set one (K1), and the caller's scope
        // (S3).
        detail::apply_stdio_idempotency(context, info.meta, connection);
        // Transport-owned fields: context_hook cannot move MCP off Interface::mcp, forge
        // approvals, or alter server defaults (spec/journal.md, #1766; spec/output-budgets.md, B2).
        auto& cs = detail::mutate_call_state(context);
        cs.default_timeout_ms = options.default_timeout_ms;
        cs.deadline_armed = false;
        context.surface = Interface::mcp;
        context.approval.reset();
        cs.mcp_approval_relay.reset();
        cs.approver_call.reset();
        cs.output_budget_meta_ask.reset();
        if (!context.output_budget_ask.has_value()) {
            const auto budget = info.meta.find(std::string(output_budget_meta_key));
            if (budget != info.meta.end() && !budget->is_null()) {
                cs.output_budget_meta_ask = std::make_shared<const detail::RawOutputBudgetAsk>(
                    detail::RawOutputBudgetAsk{*budget});
            }
        }
        context.context_scope = scope;
        cs.remote = true;
        cs.is_command_listed = listing_filter;
        // The registry applies the scope on dispatch. Meta-tools and tools/list
        // bypass dispatch, so their predicates need the same active context here.
        if (listing_filter && scope)
            context.active_context = info.active_context;
        cs.tool_strategy = std::string(tool_strategy_name(options.tool_strategy));
        cs.first_class_tools = options.tool_strategy == ToolStrategy::hybrid
                                   ? options.first_class_tools
                                   : std::nullopt;
        return context;
    }

    /// One attempt at a call with the answers `round` carries.
    /// `bound` is the validated input when the arguments are valid, the arguments otherwise.
    Attempt attempt(const std::string& name, const Json& arguments, const Json& bound, bool valid,
                    const CommandContext& base, const RegisteredCommand* command, bool gated,
                    bool acknowledged, bool can_elicit, Round& round,
                    const std::optional<std::string>& binding, std::string_view how) {
        const std::int64_t at = now();
        // Invalid input is never confirmed: the registry answers VALIDATION_ERROR instead.
        if (gated && !acknowledged && valid) {
            const auto question = detail::confirm_question(name, bound);
            if (!question || !binding) {
                return {.complete =
                            tool_result(failure(detail::confirmation_not_canonical({name}))),
                        .input_required = std::nullopt};
            }
            bool confirmed = false;
            for (const auto& entry : round.accepted) {
                confirmed = confirmed ||
                            (live(entry, "confirm", at) && string_member(entry, "q") == *question);
            }
            if (!confirmed) {
                bool asked = false;
                for (const auto& entry : round.pending) {
                    asked = asked ||
                            (live(entry, "confirm", at) && string_member(entry, "q") == *question);
                }
                const Response answer =
                    asked ? response_to(round, confirm_input_key, "confirm") : Response::missing;
                if (answer == Response::decline) {
                    return {.complete = tool_result(confirmation_declined(name)),
                            .input_required = std::nullopt};
                }
                if (answer == Response::accept) {
                    round.accepted.push_back(Json{{"k", "confirm"}, {"q", *question}, {"t", at}});
                } else if (can_elicit) {
                    return {.complete = std::nullopt,
                            .input_required = input_required(
                                confirm_input_key, *command->definition.confirm_prompt,
                                confirm_schema(), Json{{"k", "confirm"}, {"q", *question}},
                                round.accepted, *binding)};
                } else {
                    return {
                        .complete = tool_result(confirmation_required(
                            name, *command->definition.confirm_prompt, options.confirmations, how)),
                        .input_required = std::nullopt};
                }
            }
        }

        CommandContext context = base;
        std::shared_ptr<detail::McpApprovalRelay> relay;
        if (can_elicit && command != nullptr && !detail::has_approver_call(context)) {
            const Round answers = round;
            relay = std::make_shared<detail::McpApprovalRelay>(
                name, [answers, at](const std::vector<std::string>& bindings) {
                    detail::RelayAnswer answer;
                    for (const auto& entry : answers.pending) {
                        if (!live(entry, "approval", at)) {
                            continue;
                        }
                        const std::string held = string_member(entry, "b");
                        bool matches = false;
                        for (const auto& candidate : bindings) {
                            matches = matches || candidate == held;
                        }
                        if (!matches) {
                            continue;
                        }
                        const Response response =
                            response_to(answers, approval_input_key, "approve");
                        if (response == Response::decline) {
                            answer.kind = detail::RelayAnswer::Kind::decline;
                        } else if (response == Response::accept && entry.contains("e") &&
                                   entry["e"].is_number_integer()) {
                            answer.kind = detail::RelayAnswer::Kind::accept;
                            answer.binding = held;
                            answer.nonce = string_member(entry, "n");
                            answer.expires_at_ms = entry["e"].get<std::int64_t>();
                            answer.mac = string_member(entry, "m");
                        }
                    }
                    return answer;
                });
            detail::mutate_call_state(context).mcp_approval_relay = relay;
        }

        const CommandResult result = registry.execute(name, arguments, std::move(context));
        if (relay && binding) {
            if (auto hold = relay->take_hold()) {
                return {.complete = std::nullopt,
                        .input_required = input_required(
                            approval_input_key, std::move(hold->message), approval_schema(),
                            Json{{"k", "approval"},
                                 {"b", hold->binding},
                                 {"n", hold->nonce},
                                 {"e", hold->expires_at_ms},
                                 {"m", hold->mac}},
                            round.accepted, *binding)};
            }
        }
        return {.complete = tool_result(result), .input_required = std::nullopt};
    }

    /// A call that routes to the one command `name` with `arguments` as its input: the
    /// confirmation gate, then the approval relay, asked in turn. `command` is the exposed command
    /// in the active context, or null (the registry then answers the name). `how` is the tool's
    /// way to acknowledge a confirmation.
    Json single(const std::string& name, const Json& arguments, const RegisteredCommand* command,
                bool acknowledged, std::string_view how, const Json& params,
                const RequestInfo& info, const ClientRequester& ask,
                const CommandContext& context) {
        const bool gated = command != nullptr && options.confirmations != ConfirmationMode::off &&
                           command->definition.confirm_prompt.has_value();
        // Questions and their state bind the validated input, as the person decides on exactly
        // what will run: defaults filled in and undeclared members removed.
        Json bound = arguments;
        bool valid = false;
        if (command != nullptr) {
            if (auto validated = command->input_schema.validate(arguments)) {
                bound = std::move(*validated);
                valid = true;
            }
        }
        const auto binding = state_binding(context, name, bound);
        const bool can_elicit = declares_form_elicitation(info.client_capabilities) &&
                                (info.modern || static_cast<bool>(ask));
        Round round = info.modern ? modern_round(params, binding) : Round{};

        // Arm one absolute deadline across the confirmation wait and retry so a late affirmative
        // answer on a 2025 connection cannot start a mutation after the deadline expired (#1766).
        CommandContext call_ctx = context;
        const std::optional<double> requested_timeout =
            call_ctx.timeout_ms ? call_ctx.timeout_ms : detail::call_default_timeout_ms(call_ctx);
        const std::optional<double> timeout =
            requested_timeout && std::isfinite(*requested_timeout) && *requested_timeout > 0
                ? std::optional<double>(
                      (std::min)(std::ceil(*requested_timeout), detail::max_timeout_ms))
                : std::nullopt;
        const double reported_timeout_ms = timeout ? *requested_timeout : 0.0;
        std::optional<CancellationSource> deadline;
        if (timeout) {
            const std::shared_ptr<const Clock> deadline_clock =
                call_ctx.clock ? call_ctx.clock : options.clock;
            deadline.emplace(call_ctx.cancellation, deadline_clock->steady_ms() + *timeout,
                             deadline_clock);
            call_ctx.cancellation = deadline->token();
            detail::mutate_call_state(call_ctx).deadline_armed = true;
        }
        for (int rounds = 0;; ++rounds) {
            if (deadline && deadline->token().deadline_passed()) {
                return tool_result(detail::timed_out(name, reported_timeout_ms, call_ctx));
            }
            Attempt next = attempt(name, arguments, bound, valid, call_ctx, command, gated,
                                   acknowledged, can_elicit, round, binding, how);
            if (deadline && deadline->token().deadline_passed()) {
                return tool_result(detail::timed_out(name, reported_timeout_ms, call_ctx));
            }
            if (next.complete) {
                return std::move(*next.complete);
            }
            if (info.modern) {
                return std::move(*next.input_required);
            }
            if (rounds + 1 >= max_in_band_rounds) {
                return tool_result(confirmation_required(
                    name, command->definition.confirm_prompt.value_or("Run " + name),
                    ConfirmationMode::require_human));
            }
            // A 2025 connection: ask the client in band, then retry with its answers.
            Json responses = Json::object();
            for (const auto& [key_name, request] :
                 (*next.input_required)["inputRequests"].items()) {
                const auto answer = ask_in_band(request, info, ask);
                if (deadline && deadline->token().deadline_passed()) {
                    return tool_result(detail::timed_out(name, reported_timeout_ms, call_ctx));
                }
                if (!answer) {
                    // Cancelled (serve sends no reply then), or the client went away, timed out
                    // or answered with an error: nobody declined, so do not say so.
                    return tool_result(unanswered(key_name, name,
                                                  command->definition.confirm_prompt.value_or("")));
                }
                responses[key_name] = *answer;
            }
            Json retry{{"requestState", (*next.input_required)["requestState"]},
                       {"inputResponses", std::move(responses)}};
            round = modern_round(retry, binding);
        }
    }

    /// Sends an `inputRequests` entry to a 2025 client in band; its answer, or nothing.
    static std::optional<Json> ask_in_band(const Json& request, const RequestInfo& info,
                                           const ClientRequester& ask) {
        Json sent = request;
        if (info.protocol_version < elicitation_mode_version) {
            sent["params"].erase("mode");
        }
        auto answer = ask(sent);
        if (!answer || !answer->is_object()) {
            return std::nullopt;
        }
        return answer;
    }

    /// The exposed command `name` when it is available in the active context, else null.
    [[nodiscard]] std::shared_ptr<const RegisteredCommand> routable(std::string_view name,
                                                                    const RequestInfo& info) const {
        auto command = registry.get(name);
        if (!command || !is_exposed_to(command->definition.expose, Interface::mcp) ||
            !in_context(command->definition, info.active_context)) {
            return nullptr;
        }
        return command;
    }

    [[nodiscard]] bool acknowledges(const Json& flag, const RequestInfo& info) const {
        return options.confirmations == ConfirmationMode::enforce &&
               ((flag.is_boolean() && flag.get<bool>()) || is_true(info.meta, confirm_meta_key));
    }

    /// A call to a command's own tool, in any strategy.
    Json direct(const std::string& name, Json arguments, const Json& params,
                const RequestInfo& info, const ClientRequester& ask,
                const CommandContext& context) {
        const auto command = routable(name, info);
        // A command outside the active context, unknown or unexposed, is answered by the registry
        // before anyone is asked.
        bool acknowledged = false;
        if (command && options.confirmations != ConfirmationMode::off &&
            command->definition.confirm_prompt && arguments.is_object() &&
            arguments.contains("confirm")) {
            acknowledged = acknowledges(arguments["confirm"], info);
            // The acknowledgement is the server's, so the command's schema never sees it, unless
            // the command declares a `confirm` of its own.
            if (!declares_confirm_input(command->definition)) {
                arguments.erase("confirm");
            }
        } else if (command) {
            acknowledged = acknowledges(Json(), info);
        }
        return single(name, arguments, command.get(), acknowledged,
                      "repeat the call with confirm: true", params, info, ask, context);
    }

    Json afd_call(const Json& arguments, const Json& params, const RequestInfo& info,
                  const ClientRequester& ask, const CommandContext& context) {
        auto parsed = surface::parse_meta_args(
            "afd-call", arguments, "Provide { command: \"command-name\", input: {...} }");
        if (!parsed) {
            return tool_result(failure(parsed.error()));
        }
        const std::string name = (*parsed)["command"].get<std::string>();
        const Json input = parsed->contains("input") && !(*parsed)["input"].is_null()
                               ? (*parsed)["input"]
                               : Json::object();
        const auto command = routable(name, info);
        if (!command) {
            // Unknown, unexposed (D4) or outside the active context: the registry's answer.
            return tool_result(registry.execute(name, input, context));
        }
        return single(name, input, command.get(), acknowledges(member(*parsed, "confirm"), info),
                      "repeat the afd-call with confirm: true", params, info, ask, context);
    }

    /// Whether a command exposed to MCP has the name `name`.
    [[nodiscard]] bool is_exposed_command(const std::string& name) const {
        for (const auto& command : registry.list_by_exposure(Interface::mcp)) {
            if (command->definition.name == name) {
                return true;
            }
        }
        return false;
    }

    /// A grouped tool call; `std::nullopt` when `name` is not a group.
    std::optional<Json> grouped(const std::string& name, const Json& arguments, const Json& params,
                                const RequestInfo& info, const ClientRequester& ask,
                                const CommandContext& context) {
        std::vector<std::shared_ptr<const RegisteredCommand>> members;
        for (auto& command : registry.list_by_exposure(Interface::mcp)) {
            if (group_of(command->definition) == name) {
                members.push_back(std::move(command));
            }
        }
        if (members.empty()) {
            return std::nullopt;
        }
        const Json action = member(arguments, "action");
        if (!action.is_string() || action.get_ref<const std::string&>().empty()) {
            // The actions the caller is shown: those of the active context.
            std::string actions;
            std::vector<std::string> names;
            const auto visible = listing_filter ? callable(info.active_context, context) : members;
            for (const auto& command : visible) {
                if (listing_filter) {
                    names.push_back(command->definition.name);
                    if (std::none_of(members.begin(), members.end(), [&](const auto& candidate) {
                            return candidate->definition.name == command->definition.name;
                        }))
                        continue;
                }
                if (in_context(command->definition, info.active_context)) {
                    actions += (actions.empty() ? "" : ", ") +
                               surface::command_action(command->definition);
                }
            }
            // Preserve grouped routing even when all its actions were omitted.
            if (listing_filter && actions.empty())
                return tool_result(failure(detail::unknown_command(name, names, true)));
            return tool_result(failure(create_error(
                error_codes::INVALID_GROUPED_CALL,
                "Grouped tool '" + name + "' requires an 'action' parameter",
                {.suggestion = "Provide { action: \"<action>\", params: {...} }. Available "
                               "actions: " +
                               actions})));
        }
        const auto& wanted = action.get_ref<const std::string&>();
        std::vector<std::shared_ptr<const RegisteredCommand>> candidates;
        for (const auto& command : members) {
            if (surface::command_action(command->definition) == wanted) {
                candidates.push_back(command);
            }
        }
        if (candidates.size() != 1) {
            return tool_result(failure(create_error(
                candidates.empty() ? error_codes::COMMAND_NOT_FOUND : error_codes::AMBIGUOUS_ACTION,
                "Action '" + truncate_name(wanted) + "' does not identify one command in group '" +
                    truncate_name(name) + "'",
                {.suggestion = "Use afd-call with the full command name, or list tools to find a "
                               "valid action."})));
        }
        const auto& command = candidates.front();
        const Json found = member(arguments, "params");
        const Json input = found.is_null() ? Json::object() : found;
        if (!in_context(command->definition, info.active_context)) {
            return tool_result(registry.execute(command->definition.name, input, context));
        }
        return single(command->definition.name, input, command.get(),
                      acknowledges(member(arguments, "confirm"), info),
                      "repeat the " + name + " call with confirm: true", params, info, ask,
                      context);
    }

    Json afd_discover(const Json& arguments, const RequestInfo& info,
                      const CommandContext& context) {
        auto parsed = surface::parse_meta_args(
            "afd-discover", arguments,
            "Provide optional { category, tag, tagMode, search, includeMutation, limit, offset }");
        if (!parsed) {
            return tool_result(failure(parsed.error()));
        }
        const auto commands = callable(info.active_context, context);
        std::vector<const CommandDefinition*> definitions;
        for (const auto& command : commands) {
            definitions.push_back(&command->definition);
        }
        return tool_result(surface::discover(definitions, *parsed));
    }

    Json afd_detail(const Json& arguments, const RequestInfo& info, const CommandContext& context) {
        auto parsed = surface::parse_meta_args(
            "afd-detail", arguments,
            "Provide { command: \"command-name\" } or { command: [\"name-1\", \"name-2\"] } (max "
            "10)");
        if (!parsed) {
            return tool_result(failure(parsed.error()));
        }
        const auto commands = callable(info.active_context, context);
        const auto entries = listed(commands);
        std::vector<const surface::Listed*> pointers;
        std::vector<std::string> names;
        for (const auto& entry : entries) {
            pointers.push_back(&entry);
            names.push_back(entry.command->name);
        }
        return tool_result(surface::detail(pointers, *parsed, [&](std::string_view name) {
            return not_found_suggestion(name, names, true);
        }));
    }

    /// What the confirmation gate decided for a batch or pipeline.
    struct StepsDecision {
        enum class Kind { proceed, refuse, ask } kind = Kind::proceed;
        std::optional<CommandError> error;
        Json response;
    };

    /// The confirmation gate of a batch or pipeline (`tool`, sent as `request`): it asks once,
    /// before any step runs, for every gated step (an exposed command with a `confirm_prompt`),
    /// listing them all. `acknowledged` holds the `confirm` names.
    StepsDecision confirm_steps(const std::vector<std::pair<std::string, Json>>& steps,
                                const std::set<std::string>& acknowledged, std::string_view how,
                                Round& round, const std::optional<std::string>& binding,
                                const RequestInfo& info, const ClientRequester& ask) {
        using Kind = StepsDecision::Kind;
        if (options.confirmations == ConfirmationMode::off) {
            return {};
        }
        std::vector<std::pair<const std::pair<std::string, Json>*, std::string>> gated;
        std::vector<std::string> names;
        for (const auto& step : steps) {
            // Every exposed command, whatever the active context: an earlier step can change a
            // 2025 connection's context (afd-context-enter) before a later one runs.
            const auto command = registry.get(step.first);
            if (command && is_exposed_to(command->definition.expose, Interface::mcp) &&
                command->definition.confirm_prompt) {
                gated.emplace_back(&step, *command->definition.confirm_prompt);
                if (std::find(names.begin(), names.end(), step.first) == names.end()) {
                    names.push_back(step.first);
                }
            }
        }
        if (gated.empty()) {
            return {};
        }
        // The question binds the gated commands and their input as sent; the state binds the
        // caller and the whole request.
        Json gated_steps = Json::array();
        for (const auto& [step, prompt] : gated) {
            gated_steps.push_back(Json::array({step->first, step->second}));
        }
        const auto question_opt = detail::confirm_question_steps(gated_steps);
        if (!question_opt || !binding) {
            return {.kind = Kind::refuse,
                    .error = detail::confirmation_not_canonical(names),
                    .response = {}};
        }
        const std::string& question = *question_opt;
        const std::int64_t at = now();
        for (const auto& entry : round.accepted) {
            if (live(entry, "confirm", at) && string_member(entry, "q") == question) {
                return {};
            }
        }
        for (const auto& entry : round.pending) {
            if (live(entry, "confirm", at) && string_member(entry, "q") == question) {
                const Response answer = response_to(round, confirm_input_key, "confirm");
                if (answer == Response::decline) {
                    return {.kind = Kind::refuse, .error = declined_error(names), .response = {}};
                }
                if (answer == Response::accept) {
                    // Carried into a later question (the up-front approval), so it is not asked
                    // again.
                    round.accepted.push_back(Json{{"k", "confirm"}, {"q", question}, {"t", at}});
                    return {};
                }
            }
        }
        if (options.confirmations == ConfirmationMode::enforce &&
            (is_true(info.meta, confirm_meta_key) ||
             std::all_of(names.begin(), names.end(),
                         [&](const std::string& name) { return acknowledged.count(name) > 0; }))) {
            return {};
        }
        const bool can_elicit = declares_form_elicitation(info.client_capabilities) &&
                                (info.modern || static_cast<bool>(ask));
        if (can_elicit) {
            std::string message;
            if (gated.size() == 1) {
                message = gated.front().second;
            } else {
                message = "This request runs commands that need confirmation:";
                for (const auto& [step, prompt] : gated) {
                    message += "\n- " + step->first + ": " + prompt;
                }
            }
            Json asked =
                input_required(confirm_input_key, message, confirm_schema(),
                               Json{{"k", "confirm"}, {"q", question}}, round.accepted, *binding);
            if (info.modern) {
                return {.kind = Kind::ask, .error = std::nullopt, .response = std::move(asked)};
            }
            const auto answer =
                ask_in_band(asked["inputRequests"][std::string(confirm_input_key)], info, ask);
            if (answer) {
                if (string_member(*answer, "action") == "accept" &&
                    is_true(object_member(*answer, "content"), "confirm")) {
                    return {};
                }
                return {.kind = Kind::refuse, .error = declined_error(names), .response = {}};
            }
            // Cancelled, or the client went away, timed out or answered with an error: nobody
            // declined, so do not say so.
            return {.kind = Kind::refuse,
                    .error =
                        *unanswered(confirm_input_key, names.front(), gated.front().second).error,
                    .response = {}};
        }
        std::string message;
        if (gated.size() == 1 || names.size() == 1) {
            message = "'" + names.front() + "' needs confirmation: " + gated.front().second;
        } else {
            message = quoted(names) + " need confirmation";
        }
        return {.kind = Kind::refuse,
                .error = required_error(std::move(message), names, options.confirmations, how),
                .response = {}};
    }

    /// The `confirm` names of a batch or pipeline, or nothing when `confirm` is not a string array.
    static std::optional<std::set<std::string>> confirm_names(const Json& arguments) {
        std::set<std::string> names;
        const Json value = member(arguments, "confirm");
        if (value.is_null()) {
            return names;
        }
        if (!value.is_array()) {
            return std::nullopt;
        }
        for (const auto& name : value) {
            if (!name.is_string()) {
                return std::nullopt;
            }
            names.insert(name.get<std::string>());
        }
        return names;
    }

    /// The context of a batch's or pipeline's steps. When the request could carry a form
    /// elicitation, a relay that no command can claim, so the approval middleware tells the agent
    /// to call the command on its own.
    CommandContext step_context(const CommandContext& context, const RequestInfo& info,
                                const ClientRequester& ask) const {
        CommandContext steps = context;
        if (!detail::has_approver_call(context) &&
            declares_form_elicitation(info.client_capabilities) &&
            (info.modern || static_cast<bool>(ask))) {
            detail::mutate_call_state(steps).mcp_approval_relay =
                std::make_shared<detail::McpApprovalRelay>(std::string(), nullptr);
        }
        return steps;
    }

    /// The step of an up-front call as the approval middleware sees it: its validated input, or
    /// none when it names no command the caller can run or does not validate.
    [[nodiscard]] detail::UpFrontStep up_front_step(std::size_t index, const std::string& command,
                                                    const Json& input) const {
        detail::UpFrontStep step{.index = index,
                                 .command = command,
                                 .dynamic = false,
                                 .input = std::nullopt,
                                 .definition = nullptr};
        const auto found = registry.get(command);
        if (found && is_exposed_to(found->definition.expose, Interface::mcp)) {
            step.definition = definition_of(found);
            if (auto validated = found->input_schema.validate(input)) {
                step.input = std::move(*validated);
            }
        }
        return step;
    }

    /// Whether a batch or pipeline is approved up front: the request can carry a form
    /// elicitation. Every such call is planned up front, gated or not, since a step may be gated
    /// only by the approval middleware's `commands` list, which the server cannot see; the
    /// middleware's plan runs every step when none is gated.
    [[nodiscard]] static bool may_gate(const RequestInfo& info, const ClientRequester& ask) {
        return declares_form_elicitation(info.client_capabilities) &&
               (info.modern || static_cast<bool>(ask));
    }

    /// The approval answers a modern retry carries for the questions asked last round.
    [[nodiscard]] detail::UpFrontAnswers up_front_answers(const Round& round) const {
        detail::UpFrontAnswers answers;
        const std::int64_t at = now();
        const Response response = response_to(round, approval_input_key, "approve");
        for (const auto& entry : round.pending) {
            if (!live(entry, "approval", at)) {
                continue;
            }
            if (response == Response::decline) {
                answers.declined.push_back(string_member(entry, "b"));
            } else if (response == Response::accept && entry.contains("e") &&
                       entry["e"].is_number_integer()) {
                answers.accepted.push_back(
                    detail::RelayAnswer{.kind = detail::RelayAnswer::Kind::accept,
                                        .binding = string_member(entry, "b"),
                                        .nonce = string_member(entry, "n"),
                                        .expires_at_ms = entry["e"].get<std::int64_t>(),
                                        .mac = string_member(entry, "m")});
            }
        }
        return answers;
    }

    /// Runs a batch or pipeline (`run`, given its steps' context) under one up-front approval
    /// (spec/approvals.md, "One approval up front for `afd-batch` and `afd-pipe`"):
    /// nothing runs unless every gated step is approved, and the human is asked once for all.
    /// `refused` is the call's result when nothing ran.
    Json run_up_front(std::string_view tool, const Json& request, bool conditional,
                      std::vector<detail::UpFrontStep> steps, Round& round,
                      const std::optional<std::string>& binding, const RequestInfo& info,
                      const ClientRequester& ask, const CommandContext& context,
                      const std::function<Json(const CommandContext&)>& run,
                      const std::function<Json(const CommandError&)>& refused) {
        const auto call =
            detail::canonical_json_optional(Json::array({std::string(tool), request}));
        const auto attempt = [&](detail::UpFrontAnswers answers) {
            auto up_front = std::make_shared<detail::UpFrontApproval>(
                std::string(tool), call, conditional, steps, std::move(answers));
            CommandContext steps_context = step_context(context, info, ask);
            detail::mutate_call_state(steps_context).up_front_approval = up_front;
            Json result = run(steps_context);
            return std::pair{std::move(up_front), std::move(result)};
        };
        const auto finished = [&](const detail::UpFrontApproval& up_front, Json result) {
            if (auto refusal = up_front.refusal()) {
                return refused(*refusal);
            }
            return result;
        };
        if (info.modern) {
            auto [up_front, result] = attempt(up_front_answers(round));
            if (auto hold = up_front->held(); hold && binding) {
                Json questions = Json::array();
                for (const auto& question : hold->questions) {
                    questions.push_back(Json{{"k", "approval"},
                                             {"b", question.binding},
                                             {"n", question.nonce},
                                             {"e", question.expires_at_ms},
                                             {"m", question.mac}});
                }
                return input_required_all(approval_input_key, std::move(hold->message),
                                          approval_schema(), std::move(questions), round.accepted,
                                          *binding);
            }
            return finished(*up_front, std::move(result));
        }
        // A 2025 connection asks in band, then runs the call again with the answer. Nothing ran
        // while the question was pending, so running again runs each step once. A second round
        // asks again when the first answer had expired or was already used.
        detail::UpFrontAnswers answers;
        for (int rounds = 0; rounds < 2; ++rounds) {
            auto [up_front, result] = attempt(answers);
            const auto hold = up_front->held();
            if (!hold) {
                return finished(*up_front, std::move(result));
            }
            const Json request_form{{"method", "elicitation/create"},
                                    {"params",
                                     {{"mode", "form"},
                                      {"message", hold->message},
                                      {"requestedSchema", approval_schema()}}}};
            const auto answer = ask_in_band(request_form, info, ask);
            if (!answer) {
                // Nobody declined: the call fails as unanswered.
                return refused(*unanswered(approval_input_key, tool, "").error);
            }
            const bool accept = string_member(*answer, "action") == "accept" &&
                                is_true(object_member(*answer, "content"), "approve");
            answers = {};
            for (const auto& question : hold->questions) {
                if (accept) {
                    answers.accepted.push_back(
                        detail::RelayAnswer{.kind = detail::RelayAnswer::Kind::accept,
                                            .binding = question.binding,
                                            .nonce = question.nonce,
                                            .expires_at_ms = question.expires_at_ms,
                                            .mac = question.mac});
                } else {
                    answers.declined.push_back(question.binding);
                }
            }
        }
        auto [up_front, result] = attempt(answers);
        return finished(*up_front, std::move(result));
    }

    Json afd_batch(const Json& arguments, const Json& params, const RequestInfo& info,
                   const ClientRequester& ask, const CommandContext& context) {
        const bool atomic_requested = arguments.is_object() && arguments.contains("options") &&
                                      arguments["options"].is_object() &&
                                      arguments["options"].contains("atomic") &&
                                      arguments["options"]["atomic"].is_boolean() &&
                                      arguments["options"]["atomic"].get<bool>();
        const auto fail_batch = [this, atomic_requested](CommandError error) {
            const std::string t = wire::iso8601_utc(now());
            BatchResult failed = create_failed_batch_result(
                std::move(error),
                {.total_ms = 0, .average_ms = 0, .started_at = t, .completed_at = t});
            if (atomic_requested) {
                failed.summary.atomic = true;
                failed.summary.rolled_back = 0;
                failed.summary.not_rolled_back = std::vector<std::string>{};
            }
            return json_tool_result(Json(failed), true);
        };
        const auto invalid = [&fail_batch](std::optional<Json> details = std::nullopt) {
            return fail_batch(create_error(error_codes::INVALID_BATCH_REQUEST,
                                           "Invalid batch request envelope",
                                           {.suggestion = "Provide { commands: [...] } with "
                                                          "command objects",
                                            .details = std::move(details)}));
        };
        const auto acknowledged = confirm_names(arguments);
        if (!arguments.is_object() || !acknowledged) {
            return invalid();
        }
        // `context` is not an afd-batch argument: declared context fields come only from _meta.
        Json request = arguments;
        request.erase("confirm");
        request.erase("context");
        auto parsed = parse_batch_request(request);
        if (!parsed) {
            return invalid(parsed.error().details);
        }
        if (auto limit_error = check_batch_limits(*parsed, registry.max_batch_size(),
                                                  registry.max_batch_parallelism())) {
            return fail_batch(std::move(*limit_error));
        }
        std::vector<std::pair<std::string, Json>> steps;
        for (auto& item : parsed->commands) {
            // A missing or null input is an empty one, as on a command's own tool.
            if (!item.input || item.input->is_null()) {
                item.input = Json::object();
            }
            steps.emplace_back(item.command, item.input.value_or(Json::object()));
        }
        // Confirmations and the approval share one state, bound to the caller and the request.
        const auto binding = state_binding(context, "afd-batch", request);
        Round round = info.modern ? modern_round(params, binding) : Round{};
        auto decision = confirm_steps(steps, *acknowledged,
                                      "repeat the afd-batch with confirm: [the command names]",
                                      round, binding, info, ask);
        if (decision.kind == StepsDecision::Kind::ask) {
            return std::move(decision.response);
        }
        if (decision.kind == StepsDecision::Kind::refuse) {
            return fail_batch(std::move(*decision.error));
        }
        const auto run = [&](const CommandContext& steps_context) {
            CommandContext batch_ctx = steps_context;
            if (options.confirmations != ConfirmationMode::off) {
                const bool ack_meta = is_true(info.meta, confirm_meta_key);
                const std::set<std::string> ack_names = *acknowledged;
                detail::mutate_call_state(batch_ctx).check_undo =
                    [this, ack_meta, ack_names](std::string_view undo_name,
                                                const Json&) -> std::optional<CommandError> {
                    const auto found = registry.get(undo_name);
                    if (!found || !found->definition.expose.mcp ||
                        !found->definition.confirm_prompt) {
                        return std::nullopt;
                    }
                    if (options.confirmations == ConfirmationMode::require_human) {
                        return create_error(
                            error_codes::CONFIRMATION_REQUIRED,
                            "Undo '" + std::string(undo_name) + "' requires human confirmation",
                            {.suggestion =
                                 "Confirm and run '" + std::string(undo_name) + "' manually",
                             .retryable = false});
                    }
                    if (!ack_meta && !ack_names.contains(std::string(undo_name))) {
                        return create_error(
                            error_codes::CONFIRMATION_REQUIRED,
                            "Undo '" + std::string(undo_name) +
                                "' requires confirmation: " + *found->definition.confirm_prompt,
                            {.suggestion = "Include '" + std::string(undo_name) +
                                           "' in confirm or run it manually",
                             .retryable = false});
                    }
                    return std::nullopt;
                };
            }
            const BatchResult result = registry.execute_batch(*parsed, batch_ctx);
            return json_tool_result(Json(result), !result.success);
        };
        if (detail::has_approver_call(context) || !may_gate(info, ask)) {
            return run(step_context(context, info, ask));
        }
        // Steps cannot ask mid-run: the whole batch is approved up front, or nothing runs.
        std::vector<detail::UpFrontStep> up_front;
        for (std::size_t i = 0; i < steps.size(); ++i) {
            up_front.push_back(up_front_step(i, steps[i].first, steps[i].second));
        }
        return run_up_front("afd-batch", request, false, std::move(up_front), round, binding, info,
                            ask, context, run,
                            [&fail_batch](const CommandError& error) { return fail_batch(error); });
    }

    Json afd_pipe(const Json& arguments, const Json& params, const RequestInfo& info,
                  const ClientRequester& ask, const CommandContext& context) {
        const auto invalid = [](std::optional<Json> details = std::nullopt) {
            return pipeline_failure(create_error(
                error_codes::INVALID_PIPELINE_REQUEST, "Invalid pipeline request envelope",
                {.suggestion = "Provide steps with nonempty command names, object inputs, valid "
                               "conditions, and correctly typed options; input must be JSON",
                 .details = std::move(details)}));
        };
        const auto acknowledged = confirm_names(arguments);
        if (!arguments.is_object() || !acknowledged) {
            return invalid();
        }
        Json request = arguments;
        request.erase("confirm");
        auto parsed = parse_pipeline_request(request);
        if (!parsed) {
            return invalid(parsed.error().details);
        }
        std::vector<std::pair<std::string, Json>> steps;
        for (const auto& step : parsed->steps) {
            steps.emplace_back(step.command, step.input.value_or(Json::object()));
        }
        const auto binding = state_binding(context, "afd-pipe", request);
        Round round = info.modern ? modern_round(params, binding) : Round{};
        auto decision = confirm_steps(steps, *acknowledged,
                                      "repeat the afd-pipe with confirm: [the command names]",
                                      round, binding, info, ask);
        if (decision.kind == StepsDecision::Kind::ask) {
            return std::move(decision.response);
        }
        if (decision.kind == StepsDecision::Kind::refuse) {
            return pipeline_failure(*decision.error);
        }
        const auto run = [&](const CommandContext& steps_context) {
            const PipelineResult result = registry.execute_pipeline(*parsed, steps_context);
            const bool failed =
                std::any_of(result.steps.begin(), result.steps.end(), [](const StepResult& step) {
                    return step.status == StepStatus::failure;
                });
            return json_tool_result(Json(result), failed);
        };
        if (detail::has_approver_call(context) || !may_gate(info, ask)) {
            return run(step_context(context, info, ask));
        }
        // Steps cannot ask mid-run: the whole pipeline is approved up front, or nothing runs. A
        // step whose input reads an earlier step's data is not known up front; any other has its
        // `$input` references resolved, as the pipeline will.
        const PipelineContext references{
            .pipeline_input = parsed->input, .steps = {}, .previous_success = std::nullopt};
        std::vector<detail::UpFrontStep> up_front;
        bool conditional = false;
        for (std::size_t i = 0; i < parsed->steps.size(); ++i) {
            const auto& step = parsed->steps[i];
            conditional = conditional || step.when.has_value();
            const auto command = registry.get(step.command);
            if (!command || !is_exposed_to(command->definition.expose, Interface::mcp)) {
                // A command the caller cannot run is not one: it fails as a missing name.
                up_front.push_back({.index = i,
                                    .command = step.command,
                                    .dynamic = false,
                                    .input = std::nullopt,
                                    .definition = nullptr});
            } else if (step.input && reads_step_data(*step.input)) {
                up_front.push_back({.index = i,
                                    .command = step.command,
                                    .dynamic = true,
                                    .input = std::nullopt,
                                    .definition = definition_of(command)});
            } else {
                auto resolved = resolve_variables(step.input.value_or(Json::object()), references);
                up_front.push_back(resolved
                                       ? up_front_step(i, step.command, *resolved)
                                       : detail::UpFrontStep{.index = i,
                                                             .command = step.command,
                                                             .dynamic = false,
                                                             .input = std::nullopt,
                                                             .definition = definition_of(command)});
            }
        }
        return run_up_front("afd-pipe", request, conditional, std::move(up_front), round, binding,
                            info, ask, context, run,
                            [](const CommandError& error) { return pipeline_failure(error); });
    }

    Expected<Json, std::string> call_tool(const Json& params, const Json& raw_meta,
                                          const RequestInfo& info, const ClientRequester& ask,
                                          const CancellationToken& cancellation,
                                          const std::shared_ptr<const ContextScope>& scope) {
        const std::string name =
            params.is_object() && params.contains("name") && params["name"].is_string()
                ? params["name"].get<std::string>()
                : "";
        // Missing or null arguments mean an empty input, as MCP clients send.
        Json arguments = Json::object();
        if (params.is_object()) {
            if (const auto it = params.find("arguments"); it != params.end() && !it->is_null()) {
                arguments = *it;
            }
        }
        CommandContext context = call_context(info, cancellation, scope);
        if (!context.trace_id)
            return tool_result(failure(detail::trace_id_entropy_error()));
        // The key's form, before any confirmation, middleware or handler (K2).
        if (detail::stdio_idempotency_refused(context, info.meta)) {
            return tool_result(failure(invalid_idempotency_key_error()));
        }
        if (auto resolved = detail::resolve_stdio_approver(options.approver, context, raw_meta,
                                                           name, info.modern);
            resolved.internal_error) {
            return unexpected(std::string("Internal error"));
        } else if (resolved.refusal) {
            return tool_result(failure(std::move(*resolved.refusal)));
        }
        // 1. A meta-tool, whether or not the strategy lists it.
        if (name == "afd-call") {
            return afd_call(arguments, params, info, ask, context);
        }
        if (name == "afd-batch") {
            return afd_batch(arguments, params, info, ask, context);
        }
        if (name == "afd-pipe") {
            return afd_pipe(arguments, params, info, ask, context);
        }
        if (name == "afd-discover") {
            return afd_discover(arguments, info, context);
        }
        if (name == "afd-detail") {
            return afd_detail(arguments, info, context);
        }
        // 2. A grouped tool: under `grouped`, and under every other strategy when no exposed
        // command has the name, so a grouped call keeps working whichever list is served (#2632).
        if (options.tool_strategy == ToolStrategy::grouped || !is_exposed_command(name)) {
            if (auto result = grouped(name, arguments, params, info, ask, context)) {
                return std::move(*result);
            }
        }
        // 3. A command by its own name.
        return direct(name, std::move(arguments), params, info, ask, context);
    }

    // --- dispatch -----------------------------------------------------------------------------

    std::optional<std::string>
    handle(std::string_view line, const ClientRequester& ask, const CancellationToken& cancellation,
           const std::function<bool(const std::string&)>& direct_write = {},
           bool* write_failed = nullptr) {
        if (line.size() > options.max_line_bytes) {
            return error_response(nullptr, -32600, "Message too large");
        }
        const auto parsed = parse_bounded(line);
        if (!parsed) {
            return error_response(nullptr, -32700, "Parse error");
        }
        const Json& message = *parsed;
        if (message.is_array()) {
            return error_response(nullptr, -32600, "Batch requests are not supported");
        }
        if (message.is_object() && !message.contains("method") &&
            (message.contains("result") || message.contains("error"))) {
            return std::nullopt; // a response to a request this server did not send, or a late one
        }
        if (!message.is_object() || !message.contains("method") || !message["method"].is_string()) {
            const Json id = message.is_object() && message.contains("id") ? message["id"] : Json();
            return error_response(id, -32600, "Invalid Request");
        }
        const std::string& method = message["method"].get_ref<const std::string&>();
        const auto id_it = message.find("id");
        if (id_it == message.end()) {
            if (method == "notifications/cancelled" && subscriptions.enabled()) {
                const Json params =
                    message.contains("params") ? object_member(message, "params") : Json::object();
                if (params.contains("requestId")) {
                    subscriptions.cancel_modern(params["requestId"]);
                }
            }
            return std::nullopt; // a notification (notifications/initialized, …): never answered
        }
        const Json& id = *id_it;
        const Json params = message.contains("params") ? message["params"] : Json::object();

        const auto dispatch = [&]() -> std::optional<std::string> {
            // A modern request names its protocol version in _meta; a legacy one relies on
            // initialize.
            const Json meta = object_member(params, "_meta");
            const auto version = meta.find(std::string(protocol_version_key));
            const bool modern = version != meta.end() && version->is_string();
            RequestInfo info;
            info.meta = meta;
            if (modern) {
                const auto& requested = version->get_ref<const std::string&>();
                if (requested != modern_version) {
                    return error_response(
                        id, unsupported_protocol_version, "Unsupported protocol version",
                        {{"supported", Json::array({std::string(modern_version)})},
                         {"requested", requested}});
                }
                const auto capabilities = meta.find(std::string(client_capabilities_key));
                if (capabilities == meta.end() || !capabilities->is_object()) {
                    return error_response(
                        id, -32602,
                        "Missing _meta[\"io.modelcontextprotocol/clientCapabilities\"]");
                }
                info.modern = true;
                info.protocol_version = requested;
                info.client_capabilities = *capabilities;
            } else {
                info.protocol_version = legacy_version;
                info.client_capabilities = legacy_capabilities;
            }

            if (method == "server/discover") {
                return response(id, discover_result());
            }
            if (method == "initialize") {
                return response(id, initialize_result(params));
            }
            if (method == "ping" && !modern) {
                return response(id, Json::object()); // removed in 2026-07-28
            }
            // A meta-tool's `meta` argument counts as `_meta` from here on (TypeScript's
            // `liftMetaArgument`), so it can name the active context.
            Json routed = params;
            if (method == "tools/call") {
                if (auto keyed = detail::approval_key_in_params(routed)) {
                    Json result = tool_result(failure(std::move(*keyed)));
                    return response(id,
                                    modern ? modern_result(std::move(result)) : std::move(result));
                }
                if (auto refused = surface::lift_meta_argument(routed, info.meta)) {
                    Json result = tool_result(*refused);
                    return response(id,
                                    modern ? modern_result(std::move(result)) : std::move(result));
                }
            }
            std::shared_ptr<const ContextScope> scope;
            if (method == "tools/list" || method == "tools/call") {
                auto requested = request_scope(info);
                if (!requested) {
                    return error_response(id, -32602, requested.error(),
                                          {{"suggestion", "Use one of: " + known_contexts()}});
                }
                scope = std::move(*requested);
                if (scope) {
                    info.active_context = scope->active();
                }
            }
            if (method == "tools/list") {
                CommandContext context;
                if (listing_filter) {
                    context = call_context(info, cancellation, scope);
                    if (!context.trace_id)
                        return error_response(id, -32603, "Internal error");
                }
                Json result{{"tools", tools(info.active_context, context)}};
                if (!modern) {
                    return response(id, std::move(result));
                }
                result["ttlMs"] = listing_filter ? 0 : ttl_ms();
                result["cacheScope"] = listing_filter ? "private" : "public";
                return response(id, modern_result(std::move(result)));
            }
            if (method == "tools/call") {
                auto result = call_tool(routed, meta, info, modern ? ClientRequester{} : ask,
                                        cancellation, scope);
                if (!result) {
                    return error_response(id, -32603, result.error());
                }
                return response(id,
                                modern ? modern_result(std::move(*result)) : std::move(*result));
            }
            const auto resource_reply = [&](surface::RpcOutcome outcome) -> std::string {
                if (!outcome.ok) {
                    return error_response(id, outcome.error_code, std::move(outcome.error_message),
                                          std::move(outcome.error_data));
                }
                if (!modern) {
                    return response(id, std::move(outcome.result));
                }
                outcome.result["ttlMs"] = resources_ttl_ms();
                outcome.result["cacheScope"] = "public";
                return response(id, modern_result(std::move(outcome.result)));
            };
            const auto reject_cursor = [&]() -> std::optional<std::string> {
                if (!params.is_null() && !params.is_object()) {
                    return error_response(id, -32602, "Invalid params: expected an object");
                }
                if (params.is_object() && params.contains("cursor")) {
                    return error_response(id, -32602, "Pagination cursors are not supported");
                }
                return std::nullopt;
            };
            const auto require_uri = [&]() -> Expected<std::string_view, std::string> {
                if (!params.is_object()) {
                    return unexpected(error_response(
                        id, -32602, "Invalid params: expected an object with 'uri'"));
                }
                const auto uri_it = params.find("uri");
                if (uri_it == params.end() || !uri_it->is_string()) {
                    return unexpected(
                        error_response(id, -32602, "Invalid params: 'uri' must be a string"));
                }
                return std::string_view(uri_it->get_ref<const std::string&>());
            };
            if (method == "resources/list" && resource_service.has_resources()) {
                if (auto err = reject_cursor()) {
                    return err;
                }
                return resource_reply(resource_service.list_resources());
            }
            if (method == "resources/read" && resource_service.has_resources()) {
                auto uri = require_uri();
                if (!uri) {
                    return std::move(uri.error());
                }
                return resource_reply(resource_service.read_resource(*uri));
            }
            if (method == "resources/templates/list" && resource_service.has_resources()) {
                if (auto err = reject_cursor()) {
                    return err;
                }
                return resource_reply(resource_service.list_templates());
            }
            if (method == "skills/list" && resource_service.has_skills()) {
                if (auto err = reject_cursor()) {
                    return err;
                }
                return resource_reply(resource_service.list_skills());
            }
            if (method == "skills/get" && resource_service.has_skills()) {
                auto uri = require_uri();
                if (!uri) {
                    return std::move(uri.error());
                }
                return resource_reply(resource_service.get_skill(*uri));
            }
            if (method == "resources/directory/read" && resource_service.has_directory_read()) {
                auto uri = require_uri();
                if (!uri) {
                    return std::move(uri.error());
                }
                return resource_reply(resource_service.read_directory(*uri));
            }
            if (method == "subscriptions/listen" && modern && subscriptions.enabled()) {
                auto admission = subscriptions.admit_modern_listen(
                    id, params, info, options.context_hook, cancellation,
                    static_cast<bool>(direct_write));
                if (admission.cancelled) {
                    return std::nullopt;
                }
                if (!admission.ok) {
                    return error_response(id, admission.error_code,
                                          std::move(admission.error_message),
                                          std::move(admission.error_data));
                }
                if (direct_write) {
                    if (cancellation.is_cancelled()) {
                        subscriptions.mark_ack_delivered(admission.sub, false);
                        return std::nullopt;
                    }
                    const bool ok = direct_write(admission.ack_line);
                    subscriptions.mark_ack_delivered(admission.sub, ok);
                    if (!ok && write_failed != nullptr) {
                        *write_failed = true;
                    }
                    return std::nullopt;
                }
                return std::move(admission.ack_line);
            }
            if (method == "resources/subscribe" && !modern && subscriptions.enabled()) {
                return resource_reply(
                    subscriptions.admit_legacy_subscribe(params, info, options.context_hook));
            }
            if (method == "resources/unsubscribe" && !modern && subscriptions.enabled()) {
                return resource_reply(subscriptions.legacy_unsubscribe(params));
            }
            return error_response(id, -32601, "Method not found: " + method);
        };
#if AFD_HAS_EXCEPTIONS
        try {
            return dispatch();
        } catch (...) {
            return error_response(id, -32603, "Internal error");
        }
#else
        return dispatch();
#endif
    }
};

std::string_view tool_strategy_name(ToolStrategy strategy) noexcept {
    switch (strategy) {
    case ToolStrategy::individual:
        return "individual";
    case ToolStrategy::lazy:
        return "lazy";
    case ToolStrategy::hybrid:
        return "hybrid";
    case ToolStrategy::grouped:
        break;
    }
    return "grouped";
}

Expected<std::unique_ptr<StdioServer>> StdioServer::create(const CommandRegistry& registry,
                                                           StdioServerOptions options) {
    std::string secret = options.state_secret;
    if (!secret.empty() && secret.size() < min_state_secret_bytes) {
        return unexpected("state_secret must be at least " +
                          std::to_string(min_state_secret_bytes) + " bytes");
    }
    if (secret.empty()) {
        std::random_device device;
        while (secret.size() < min_state_secret_bytes) {
            auto word = device();
            for (std::size_t b = 0; b < sizeof word && secret.size() < min_state_secret_bytes;
                 ++b) {
                secret.push_back(static_cast<char>(word & 0xFFU));
                word >>= 8;
            }
        }
    }
    if (options.tools_list_ttl_ms && *options.tools_list_ttl_ms < 0) {
        return unexpected(std::string("tools_list_ttl_ms must not be negative"));
    }
    if (options.default_timeout_ms) {
        const double timeout_value = *options.default_timeout_ms;
        if (!std::isfinite(timeout_value) || timeout_value < 0.0) {
            return unexpected(
                std::string("default_timeout_ms must be a positive finite number, 0, or unset"));
        }
        if (timeout_value == 0.0) {
            options.default_timeout_ms.reset();
        }
    }
    if (auto fault = surface::first_class_fault(registry, options)) {
        return unexpected(std::move(*fault));
    }
    if (!options.contexts.empty()) {
        std::set<std::string> configured;
        for (const auto& config : options.contexts) {
            if (config.name.find_first_not_of(" \t\r\n") == std::string::npos) {
                return unexpected(std::string("Context names must not be blank"));
            }
            if (!configured.insert(config.name).second) {
                return unexpected("Context '" + config.name + "' is configured twice");
            }
        }
        for (const auto name : afd_context_command_names) {
            const auto command = registry.get(name);
            if (!command || !is_exposed_to(command->definition.expose, Interface::mcp)) {
                return unexpected("contexts are set but " + std::string(name) +
                                  " is not registered and exposed to MCP: call "
                                  "afd::register_context_commands(registry, contexts) first");
            }
        }
        // The server and the context tools must serve the same contexts. The handler is read
        // directly, outside the registry, so only one that needs no approval is: the registry
        // would refuse a gated one that no approval step admitted.
        const auto context_list = registry.get("afd-context-list");
        const auto mode = approval_mode(context_list->definition.approval);
        if (mode && *mode != ApprovalMode::not_required) {
            return unexpected(std::string(
                "afd-context-list declares an approval policy, so the server cannot read the "
                "contexts it serves: register the context commands without one "
                "(afd::register_context_commands)"));
        }
        CommandContext probe;
        const Json listed(context_list->definition.handler(Json::object(), probe));
        std::set<std::string> registered;
        if (listed.contains("data") && listed["data"].contains("contexts")) {
            for (const auto& entry : listed["data"]["contexts"]) {
                if (entry.contains("name") && entry["name"].is_string()) {
                    registered.insert(entry["name"].get<std::string>());
                }
            }
        }
        if (registered != configured) {
            return unexpected(std::string(
                "contexts differ from those passed to afd::register_context_commands: pass the "
                "same list to both"));
        }
    }
    auto resource_service =
        surface::ResourceService::create(std::move(options.resources), std::move(options.skills));
    if (!resource_service) {
        return unexpected(resource_service.error());
    }
    options.resources.reset();
    options.skills.reset();
    if (auto problem = surface::validate_subscription_config(options.resource_subscriptions,
                                                             resource_service->has_provider())) {
        return unexpected(std::move(*problem));
    }
    auto compiled_context_fields = detail::compile_context_fields(registry.context_fields());
    if (!compiled_context_fields) {
        return unexpected(compiled_context_fields.error());
    }
    auto subscription_config = std::move(options.resource_subscriptions);
    options.resource_subscriptions.reset();
    const bool has_configured_clock = options.clock != nullptr;
    if (!options.clock) {
        options.clock = std::make_shared<SystemClock>();
    }
    if (auto problem = detail::check_stdio_idempotency(registry, options.default_timeout_ms)) {
        return unexpected(std::move(*problem)); // S8, against this server's default deadline
    }
    options.state_secret.clear();
    return std::unique_ptr<StdioServer>(new StdioServer(std::make_unique<State>(
        registry, std::move(options), std::move(secret), std::move(*resource_service),
        std::move(subscription_config), std::move(compiled_context_fields->schemas),
        has_configured_clock)));
}

StdioServer::StdioServer(std::unique_ptr<State> state) : state_(std::move(state)) {}

StdioServer::~StdioServer() = default;

std::optional<std::string> StdioServer::handle_message(std::string_view line,
                                                       const ClientRequester& ask,
                                                       const CancellationToken& cancellation) {
    return state_->handle(line, ask, cancellation);
}

Json StdioServer::tools() const {
    CommandContext context;
    if (state_->listing_filter) {
        context = state_->call_context({}, {}, nullptr);
        if (!context.trace_id)
            return Json::array();
    }
    return state_->tools(std::nullopt, context);
}

std::optional<std::string>
StdioServer::notify_resource_updated(std::string_view uri, const ResourceUpdateOptions& options) {
    return state_->subscriptions.notify_resource_updated(uri, options);
}

void StdioServer::close_subscriptions() {
    state_->subscriptions.close_subscriptions();
}

std::size_t StdioServer::active_subscription_count() const {
    return state_->subscriptions.active_slot_count();
}

namespace {

/// One line read from the client: its text, or a line over the limit.
struct Line {
    std::string text;
    bool too_long = false;
    /// The request's id, when it is a request.
    std::optional<Json> id;
    /// Set when `notifications/cancelled` named it while it waited in the queue.
    bool cancelled = false;
};

/// Shared between the reader thread and the thread that handles messages.
struct Connection {
    std::mutex mutex;
    std::condition_variable changed;
    std::deque<Line> queue;
    bool eof = false;
    bool out_failed = false;
    std::atomic<bool> stop{false};
    // The request being handled, so `notifications/cancelled` can reach it.
    std::optional<Json> current_id;
    std::shared_ptr<CancellationSource> current_cancel;
    // The elicitation request waiting for the client's response, and the response.
    std::optional<std::string> waiting_for;
    std::optional<Json> answer;
};

/// Reads one line of at most `limit` bytes from `in`; `std::nullopt` at EOF or stop.
std::optional<Line> read_line(std::istream& in, std::size_t limit, const std::atomic<bool>& stop) {
    Line line;
    char c = 0;
    bool got_any = false;
    while (!stop.load(std::memory_order_acquire) && in.get(c)) {
        got_any = true;
        if (c == '\n') {
            break;
        }
        if (line.text.size() < limit) {
            line.text.push_back(c);
        } else {
            line.too_long = true; // keep reading to the end of the line, but store nothing more
        }
    }
    if (!got_any || stop.load(std::memory_order_acquire)) {
        return std::nullopt;
    }
    if (!line.text.empty() && line.text.back() == '\r') {
        line.text.pop_back();
    }
    return line;
}

/// Routes what the client sends: a cancellation reaches its call (running or queued) or an
/// active `subscriptions/listen` stream, a response reaches the elicitation waiting for it, and
/// everything else waits in the queue.
void route(Connection& connection, surface::SubscriptionHub& subscriptions, Line line) {
    if (!line.too_long) {
        const auto parsed = parse_bounded(line.text);
        if (parsed && parsed->is_object()) {
            const Json& message = *parsed;
            if (string_member(message, "method") == "notifications/cancelled") {
                const Json params = object_member(message, "params");
                if (!params.contains("requestId")) {
                    return;
                }
                const Json& id = params["requestId"];
                // Cancel the running or queued request FIRST, then remove any already-admitted
                // modern subscription under `subscriptions.mutex_`. Combined with
                // `admit_modern_listen` checking `cancellation.is_cancelled()` inside
                // `subscriptions.mutex_`, no interleaving can drop a cancellation during admission.
                {
                    const std::lock_guard lock(connection.mutex);
                    if (connection.current_id && id == *connection.current_id) {
                        connection.current_cancel->cancel();
                        connection.changed.notify_all();
                    }
                    // A request still in the queue is cancelled before it starts; an unknown or
                    // finished one is ignored.
                    for (auto& queued : connection.queue) {
                        if (queued.id && *queued.id == id) {
                            queued.cancelled = true;
                        }
                    }
                }
                if (subscriptions.enabled()) {
                    subscriptions.cancel_modern(id);
                }
                return;
            }
            const std::lock_guard lock(connection.mutex);
            if (!message.contains("method") && message.contains("id")) {
                // A response: the elicitation waiting for it takes it; any other is dropped.
                if (connection.waiting_for && message["id"].is_string() &&
                    message["id"].get_ref<const std::string&>() == *connection.waiting_for) {
                    connection.answer = message;
                    connection.changed.notify_all();
                }
                return;
            }
            if (message.contains("id")) {
                line.id = message["id"];
            }
        }
    }
    const std::lock_guard lock(connection.mutex);
    connection.queue.push_back(std::move(line));
    connection.changed.notify_all();
}

} // namespace

void StdioServer::serve(std::istream& in, std::ostream& out) {
    Connection connection;
    // Writes are serialized on their own lock, never under `connection.mutex`: a client that
    // stops reading must not stop the reader thread from draining its input.
    std::mutex write_mutex;
    const auto write = [&](const std::string& text) -> bool {
        const std::lock_guard lock(write_mutex);
        out << text << '\n';
        out.flush();
        return static_cast<bool>(out);
    };
    const std::size_t limit = state_->options.max_line_bytes;
    // Joins the reader on normal exit and on exception unwind (never std::terminate), without
    // relying on std::jthread (missing from Apple Clang 15/16 libc++). Declared after `connection`
    // so it joins before `connection` is destroyed.
    struct ReaderGuard {
        Connection& connection;
        const std::function<void()>& on_shutdown;
        std::thread thread;
        ~ReaderGuard() {
            connection.stop.store(true, std::memory_order_release);
            bool at_eof = false;
            {
                const std::lock_guard lock(connection.mutex);
                at_eof = connection.eof;
            }
            if (!at_eof && on_shutdown) {
#if AFD_HAS_EXCEPTIONS
                try {
                    on_shutdown();
                } catch (...) { // never throw from a destructor
                }
#else
                on_shutdown();
#endif
            }
            if (thread.joinable()) {
                thread.join();
            }
        }
    };
    auto& subscriptions = state_->subscriptions;
    if (subscriptions.enabled()) {
        subscriptions.attach_transport();
    }
    ReaderGuard reader{connection, state_->options.on_shutdown,
                       std::thread([&connection, &subscriptions, &in, limit] {
                           struct NotifyEof {
                               Connection& conn;
                               surface::SubscriptionHub& subs;
                               ~NotifyEof() {
                                   if (subs.enabled()) {
                                       subs.disconnect_transport();
                                   }
                                   const std::lock_guard lock(conn.mutex);
                                   conn.eof = true;
                                   conn.changed.notify_all();
                               }
                           };
                           const NotifyEof notify{connection, subscriptions};
#if AFD_HAS_EXCEPTIONS
                           try {
#endif
                               while (auto line = read_line(in, limit, connection.stop)) {
                                   if (line->text.empty() && !line->too_long) {
                                       continue;
                                   }
                                   route(connection, subscriptions, std::move(*line));
                               }
#if AFD_HAS_EXCEPTIONS
                           } catch (...) {
                               // Stream failure or parse error ends the input side cleanly;
                               // NotifyEof wakes serve().
                           }
#endif
                       })};

    // Joins the subscription writer on normal exit and on exception unwind, releasing all open
    // subscription slots immediately on disconnect (RS2).
    struct WriterGuard {
        surface::SubscriptionHub& hub;
        std::thread thread;
        ~WriterGuard() {
            hub.detach_transport();
            if (thread.joinable()) {
                thread.join();
            }
        }
    };
    WriterGuard writer{subscriptions,
                       subscriptions.enabled() ? std::thread([&subscriptions, &connection, &write] {
#if AFD_HAS_EXCEPTIONS
                           try {
#endif
                               subscriptions.run_writer(write, [&connection] {
                                   const std::lock_guard lock(connection.mutex);
                                   connection.out_failed = true;
                                   connection.changed.notify_all();
                               });
#if AFD_HAS_EXCEPTIONS
                           } catch (...) {
                               subscriptions.detach_transport();
                               const std::lock_guard lock(connection.mutex);
                               connection.out_failed = true;
                               connection.changed.notify_all();
                           }
#endif
                       })
                                               : std::thread{}};

    std::uint64_t asked = 0;
    const auto timeout = std::chrono::milliseconds(state_->options.elicitation_timeout_ms);
    const ClientRequester ask = [&](const Json& request) -> std::optional<Json> {
        const std::string request_id = std::string(elicitation_id_prefix) + std::to_string(++asked);
        CancellationToken cancelled;
        {
            const std::lock_guard lock(connection.mutex);
            connection.waiting_for = request_id;
            connection.answer.reset();
            cancelled = connection.current_cancel->token();
        }
        struct WaitingReset {
            Connection& conn;
            ~WaitingReset() {
                const std::lock_guard lock(conn.mutex);
                conn.waiting_for.reset();
            }
        };
        const WaitingReset reset{connection};
        Json message = request;
        message["jsonrpc"] = "2.0";
        message["id"] = request_id;
        if (!write(wire::serialize(message))) {
            return std::nullopt;
        }
        std::unique_lock lock(connection.mutex);
        // Cancellation sets no condition the wait can see without a notify, so poll it too.
        const auto deadline = std::chrono::steady_clock::now() + timeout;
        while (!connection.answer && !connection.eof && !cancelled.is_cancelled() &&
               std::chrono::steady_clock::now() < deadline) {
            connection.changed.wait_until(lock,
                                          (std::min)(deadline, std::chrono::steady_clock::now() +
                                                                   std::chrono::milliseconds(100)));
        }
        auto answer = std::move(connection.answer);
        connection.answer.reset();
        if (!answer || !answer->contains("result")) {
            return std::nullopt;
        }
        return (*answer)["result"];
    };

    while (true) {
        Line line;
        CancellationToken token;
        {
            std::unique_lock lock(connection.mutex);
            connection.changed.wait(lock, [&] {
                return !connection.queue.empty() || connection.eof || connection.out_failed;
            });
            if (connection.out_failed || connection.queue.empty()) {
                break;
            }
            line = std::move(connection.queue.front());
            connection.queue.pop_front();
            // A request cancelled while waiting in the queue must never run its handler or receive
            // a reply (#1766).
            if (line.cancelled) {
                continue;
            }
            connection.current_id = line.id;
            connection.current_cancel = std::make_shared<CancellationSource>();
            token = connection.current_cancel->token();
        }
        bool write_failed = false;
        const auto reply =
            line.too_long
                ? std::optional<std::string>(error_response(nullptr, -32600, "Message too large"))
                : state_->handle(line.text, ask, token, write, &write_failed);
        {
            const std::lock_guard lock(connection.mutex);
            connection.current_id.reset();
        }
        if (write_failed) {
            break;
        }
        // A cancelled request gets no response (MCP, cancellation).
        if (reply && !(line.id && token.is_cancelled())) {
            if (!write(*reply)) {
                break;
            }
        }
    }
}

} // namespace afd::inline v0_3::mcp
