#pragma once

#include "afd/batch.hpp"
#include "afd/command.hpp"
#include "afd/errors.hpp"
#include "afd/mcp_stdio.hpp"
#include "afd/result.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "detail/json_io.hpp"

namespace afd::inline v0_3::mcp::detail_helpers {

// The `inputRequests` keys of the two questions.
inline constexpr std::string_view confirm_input_key = "confirm";
inline constexpr std::string_view approval_input_key = "approval";

inline std::string response(const Json& id, Json result) {
    return wire::serialize(Json{{"jsonrpc", "2.0"}, {"id", id}, {"result", std::move(result)}});
}

inline std::string error_response(const Json& id, int code, std::string message,
                                  Json data = nullptr) {
    Json error{{"code", code}, {"message", std::move(message)}};
    if (!data.is_null()) {
        error["data"] = std::move(data);
    }
    return wire::serialize(Json{{"jsonrpc", "2.0"}, {"id", id}, {"error", std::move(error)}});
}

/// `object[key]` when it is an object, else an empty object.
inline Json object_member(const Json& object, std::string_view key) {
    if (!object.is_object()) {
        return Json::object();
    }
    const auto found = object.find(std::string(key));
    return found != object.end() && found->is_object() ? *found : Json::object();
}

/// `object[key]` when it is a string, else empty. Client data is read only through this and
/// the other checked readers: nlohmann's `value()` throws (or aborts without exceptions) when the
/// member has another type.
inline std::string string_member(const Json& object, std::string_view key) {
    if (!object.is_object()) {
        return {};
    }
    const auto found = object.find(std::string(key));
    return found != object.end() && found->is_string() ? found->get<std::string>() : std::string();
}

inline bool is_true(const Json& object, std::string_view key) {
    if (!object.is_object()) {
        return false;
    }
    const auto found = object.find(std::string(key));
    return found != object.end() && found->is_boolean() && found->get<bool>();
}

/// Whether `capabilities` declare form elicitation: `elicitation: {}` (form by default) or
/// `elicitation: {form: {...}}`.
inline bool declares_form_elicitation(const Json& capabilities) {
    const Json elicitation = object_member(capabilities, "elicitation");
    if (!capabilities.is_object() || !capabilities.contains("elicitation") ||
        !capabilities["elicitation"].is_object()) {
        return false;
    }
    return elicitation.empty() || elicitation.contains("form");
}

inline Json form_schema(std::string_view field, std::string_view title,
                        std::string_view description) {
    return Json{{"type", "object"},
                {"properties",
                 {{std::string(field),
                   {{"type", "boolean"}, {"title", title}, {"description", description}}}}},
                {"required", Json::array({std::string(field)})}};
}

inline Json confirm_schema() {
    return form_schema("confirm", "Confirm", "Run the command");
}

inline Json approval_schema() {
    return form_schema("approve", "Approve", "Allow this action to run");
}

/// The `confirm` property a confirm-gated tool advertises under `enforce`.
inline Json confirm_property() {
    return Json{{"type", "boolean"},
                {"description", "Set to true to confirm this command, once the user intends it. "
                                "The server asks for confirmation when it is missing."}};
}

/// Whether a command's validation input schema declares a `confirm` property.
inline bool declares_confirm_input(const CommandDefinition& command) {
    const Json properties = object_member(command.input_schema, "properties");
    return properties.contains("confirm");
}

/// Whether a command's advertised input schema already declares a `confirm` property.
inline bool advertises_confirm_input(const CommandDefinition& command) {
    const Json& schema =
        command.advertised_input_schema ? *command.advertised_input_schema : command.input_schema;
    const Json properties = object_member(schema, "properties");
    return properties.contains("confirm");
}

/// `'a', 'b'`.
inline std::string quoted(const std::vector<std::string>& names) {
    std::string out;
    for (const auto& name : names) {
        out += (out.empty() ? "'" : ", '") + name + "'";
    }
    return out;
}

inline CommandError declined_error(const std::vector<std::string>& names) {
    return CommandError{
        .code = error_codes::CONFIRMATION_DECLINED,
        .message = "The user did not confirm " + quoted(names),
        .suggestion =
            "Do not run this again without asking the user first; the user chose not to proceed.",
        .retryable = false,
        .recovery = Recovery{.kind = RecoveryKind::stop},
        .details = Json{{"commands", names}},
        .cause = nullptr,
    };
}

inline CommandResult confirmation_declined(std::string_view command) {
    return failure(declined_error({std::string(command)}));
}

/// CONFIRMATION_REQUIRED for `names`; `how` is the tool's way to acknowledge, such as "repeat
/// the call with confirm: true".
inline CommandError required_error(std::string message, const std::vector<std::string>& names,
                                   ConfirmationMode mode, std::string_view how) {
    return CommandError{
        .code = error_codes::CONFIRMATION_REQUIRED,
        .message = std::move(message),
        .suggestion =
            mode == ConfirmationMode::enforce
                ? "Make sure the user intends this, then " + std::string(how) + "."
                : std::string("This server accepts only a confirmation from the user: use an "
                              "MCP client that supports elicitation."),
        .retryable = false,
        // The user confirms, which spec/recovery.md's rule 5 keeps out of a recovery's input.
        .recovery = Recovery{.kind = RecoveryKind::external},
        .details = Json{{"commands", names}},
        .cause = nullptr,
    };
}

inline CommandResult
confirmation_required(std::string_view command, std::string_view prompt, ConfirmationMode mode,
                      std::string_view how = "repeat the call with confirm: true") {
    return failure(
        required_error("'" + std::string(command) + "' needs confirmation: " + std::string(prompt),
                       {std::string(command)}, mode, how));
}

/// The result when a 2025 client asked in band gave no answer.
inline CommandResult unanswered(std::string_view key, std::string_view command,
                                std::string_view prompt) {
    const bool confirmation = key == confirm_input_key;
    return failure(CommandError{
        .code = confirmation ? error_codes::CONFIRMATION_REQUIRED : error_codes::APPROVAL_REQUIRED,
        .message = confirmation
                       ? "'" + std::string(command) + "' needs confirmation: " + std::string(prompt)
                       : std::string(command) + " needs approval before it runs",
        .suggestion = std::string("The client did not answer the ") +
                      (confirmation ? "confirmation" : "approval") +
                      " question. Ask the user, then call again.",
        .retryable = false,
        .recovery = Recovery{.kind = RecoveryKind::external},
        .details = std::nullopt,
        .cause = nullptr,
    });
}

/// A `tools/call` result: `structured` as `structuredContent` and the same JSON as text.
inline Json json_tool_result(Json structured, bool is_error) {
    std::string text = wire::serialize(structured);
    return {{"content", {{{"type", "text"}, {"text", std::move(text)}}}},
            {"structuredContent", std::move(structured)},
            {"isError", is_error}};
}

inline Json tool_result(const CommandResult& result) {
    return json_tool_result(Json(result), !result.success);
}

inline BatchTiming no_time(std::int64_t now) {
    const std::string at = wire::iso8601_utc(now);
    return BatchTiming{.total_ms = 0, .average_ms = 0, .started_at = at, .completed_at = at};
}

/// The result of a batch that runs nothing: no item results, and `error`.
inline Json batch_failure(CommandError error, std::int64_t now) {
    return json_tool_result(Json(create_failed_batch_result(std::move(error), no_time(now))), true);
}

/// The result of a pipeline that runs no step: one synthetic failed step at index -1, as
/// TypeScript reports it.
inline Json pipeline_failure(const CommandError& error) {
    return json_tool_result(Json{{"metadata",
                                  {{"confidence", 0},
                                   {"confidenceBreakdown", Json::array()},
                                   {"reasoning", Json::array()},
                                   {"warnings", Json::array()},
                                   {"sources", Json::array()},
                                   {"alternatives", Json::array()},
                                   {"executionTimeMs", 0},
                                   {"completedSteps", 0},
                                   {"totalSteps", 0}}},
                                 {"steps", Json::array({Json{{"index", -1},
                                                             {"command", ""},
                                                             {"status", "failure"},
                                                             {"executionTimeMs", 0},
                                                             {"error", Json(error)}}})}},
                            true);
}

/// A meta-tool argument's value, or `null` when absent.
inline Json member(const Json& object, std::string_view key) {
    if (!object.is_object()) {
        return nullptr;
    }
    const auto found = object.find(std::string(key));
    return found != object.end() ? *found : Json();
}

} // namespace afd::inline v0_3::mcp::detail_helpers
