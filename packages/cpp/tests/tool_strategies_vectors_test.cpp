// The hybrid tool strategy (spec/tool-strategies.md, "Hybrid", H1 to H8): every server and
// construction failure of spec/vectors/tool-strategies.json, then what the file does not pin: each
// first-class tool equals the individual strategy's, afd-help's report, the instructions and
// listChanged.
#include "afd/afd.hpp"
#include "afd/mcp_stdio.hpp"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "vector_harness.hpp"
#include <doctest.h>

using afd::Json;
using afd::mcp::ConfirmationMode;
using afd::mcp::StdioServer;
using afd::mcp::StdioServerOptions;
using afd::mcp::ToolStrategy;

// Named, not anonymous: a unity build can put this file in one unit with any other test file.
namespace hybrid_test {

Json vectors() {
    return afd_test::load_vectors("tool-strategies.json");
}

std::optional<ToolStrategy> strategy_named(const std::string& name) {
    if (name == "individual") {
        return ToolStrategy::individual;
    }
    if (name == "grouped") {
        return ToolStrategy::grouped;
    }
    if (name == "lazy") {
        return ToolStrategy::lazy;
    }
    if (name == "hybrid") {
        return ToolStrategy::hybrid;
    }
    return std::nullopt;
}

/// The file's commands and, with `config.contexts`, its contexts, on one registry: each takes an
/// object with no required properties and succeeds with its input as data.
std::shared_ptr<afd::CommandRegistry> registry_for(const Json& file, const Json& config,
                                                   std::vector<afd::ContextConfig>& contexts) {
    auto registry = std::make_shared<afd::CommandRegistry>();
    for (const auto& spec : file["commands"]) {
        afd::CommandDefinition command{
            .name = spec["name"].get<std::string>(),
            .description = spec["description"].get<std::string>(),
            .handler = [](const Json& input, afd::CommandContext&) { return afd::success(input); },
            .mutation = spec.value("mutation", false),
            .expose = {.mcp = spec["expose"].value("mcp", false)}};
        if (spec.contains("contexts")) {
            for (const auto& context : spec["contexts"]) {
                command.contexts.push_back(context.get<std::string>());
            }
        }
        if (spec.contains("destructive")) {
            command.destructive = spec["destructive"].get<bool>();
        }
        if (spec.contains("confirmPrompt")) {
            command.confirm_prompt = spec["confirmPrompt"].get<std::string>();
        }
        REQUIRE_FALSE(registry->register_command(std::move(command)));
    }
    if (config.value("contexts", false)) {
        for (const auto& context : file["contexts"]) {
            contexts.push_back({.name = context["name"].get<std::string>(),
                                .description = context["description"].get<std::string>()});
        }
        REQUIRE_FALSE(afd::register_context_commands(*registry, contexts));
    }
    if (config.value("bootstrap", false)) {
        REQUIRE_FALSE(afd::register_bootstrap_commands(*registry));
    }
    return registry;
}

StdioServerOptions options_for(const Json& config, std::vector<afd::ContextConfig> contexts) {
    StdioServerOptions options;
    const auto strategy = strategy_named(config["toolStrategy"].get<std::string>());
    REQUIRE(strategy);
    options.tool_strategy = *strategy;
    if (config.contains("firstClassTools")) {
        std::vector<std::string> names;
        for (const auto& name : config["firstClassTools"]) {
            names.push_back(name.get<std::string>());
        }
        options.first_class_tools = std::move(names);
    }
    options.contexts = std::move(contexts);
    if (config.contains("confirmations")) {
        const auto mode = config["confirmations"].get<std::string>();
        options.confirmations = mode == "enforce"         ? ConfirmationMode::enforce
                                : mode == "require-human" ? ConfirmationMode::require_human
                                                          : ConfirmationMode::off;
    }
    if (config.contains("toolsListTtlMs")) {
        options.tools_list_ttl_ms = config["toolsListTtlMs"].get<std::int64_t>();
    }
    return options;
}

/// A modern-era (MCP 2026-07-28) request's `_meta`, with the active context when given.
Json modern_meta(const Json& context) {
    return context.is_string() ? afd_test::modern_meta({{"dev.afd/context", context}})
                               : afd_test::modern_meta();
}

Json send(StdioServer& server, std::string_view method, Json params) {
    return afd_test::rpc_result(
        afd_test::send_rpc(server, afd_test::rpc_request(method, std::move(params))));
}

Json list(StdioServer& server, const Json& context = nullptr) {
    return send(server, "tools/list", {{"_meta", modern_meta(context)}});
}

Json call(StdioServer& server, const std::string& tool, const Json& arguments,
          const Json& context = nullptr) {
    return afd_test::tool_text(afd_test::send_rpc(
        server, afd_test::rpc_request(
                    "tools/call",
                    {{"name", tool}, {"arguments", arguments}, {"_meta", modern_meta(context)}})));
}

std::vector<std::string> names(const Json& tools) {
    std::vector<std::string> out;
    for (const auto& tool : tools) {
        out.push_back(tool["name"].get<std::string>());
    }
    return out;
}

std::vector<std::string> strings(const Json& array) {
    std::vector<std::string> out;
    for (const auto& entry : array) {
        out.push_back(entry.get<std::string>());
    }
    return out;
}

/// One built server of the file, with its registry.
struct Built {
    std::shared_ptr<afd::CommandRegistry> registry;
    std::unique_ptr<StdioServer> server;
};

Built build(const Json& file, const Json& config) {
    std::vector<afd::ContextConfig> contexts;
    auto registry = registry_for(file, config, contexts);
    auto server = StdioServer::create(*registry, options_for(config, contexts));
    REQUIRE(server);
    return {std::move(registry), std::move(*server)};
}

TEST_CASE("spec/vectors/tool-strategies.json: the cap and the tool names") {
    const Json file = vectors();
    CHECK(file["cap"].get<std::size_t>() == afd::mcp::max_first_class_tools);
    CHECK(strings(file["metaTools"]) == std::vector<std::string>{"afd-discover", "afd-detail",
                                                                 "afd-call", "afd-batch",
                                                                 "afd-pipe"});
    CHECK(strings(file["contextTools"]) ==
          std::vector<std::string>(std::begin(afd::afd_context_command_names),
                                   std::end(afd::afd_context_command_names)));
}

/// Each server of `file`: its lists, ttlMs and calls.
void check_servers(const Json& file) {
    for (const auto& entry : file["servers"]) {
        const std::string id = entry["id"].get<std::string>();
        CAPTURE(id);
        auto built = build(file, entry["config"]);
        for (const auto& expected : entry["lists"]) {
            const Json context = expected.value("context", Json(nullptr));
            CAPTURE(context.dump());
            const Json result = list(*built.server, context);
            CHECK(names(result["tools"]) == strings(expected["tools"]));
            CHECK(result["ttlMs"] == entry["ttlMs"]);
        }
        for (const auto& expected : entry["calls"]) {
            const std::string tool = expected["tool"].get<std::string>();
            CAPTURE(tool);
            const Json context = expected.value("context", Json(nullptr));
            CAPTURE(context.dump());
            const Json arguments =
                expected.contains("arguments") ? expected["arguments"] : Json::object();
            const Json result = call(*built.server, tool, arguments, context);
            CHECK(result["success"] == expected["expected"]["success"]);
            if (expected["expected"].contains("code")) {
                CHECK(result["error"]["code"] == expected["expected"]["code"]);
            }
            // `expected.recovery`: `error.recovery` equals it, and `null` means none, which the
            // wire omits (spec/tool-strategies.md, "Conformance").
            if (expected["expected"].contains("recovery")) {
                const Json& want = expected["expected"]["recovery"];
                const Json& error = result["error"];
                CHECK(error.value("recovery", Json(nullptr)) == want);
                if (want.is_null()) {
                    CHECK_FALSE(error.contains("recovery"));
                }
            }
        }
    }
}

/// Each construction failure of `file` fails to build, naming its entry.
void check_construction_failures(const Json& file) {
    for (const auto& entry : file["constructionFailures"]) {
        const std::string id = entry["id"].get<std::string>();
        CAPTURE(id);
        std::vector<afd::ContextConfig> contexts;
        auto registry = registry_for(file, entry["config"], contexts);
        auto server = StdioServer::create(*registry, options_for(entry["config"], contexts));
        REQUIRE_FALSE(server);
        if (entry["entry"].is_string()) {
            const std::string wanted = "'" + entry["entry"].get<std::string>() + "'";
            CHECK(server.error().find(wanted) != std::string::npos);
        }
    }
}

TEST_CASE("spec/vectors/tool-strategies.json: servers") {
    const Json file = vectors();
    REQUIRE(file["servers"].size() == 4);
    check_servers(file);
}

TEST_CASE("spec/vectors/tool-strategies.json: construction failures") {
    const Json file = vectors();
    REQUIRE(file["constructionFailures"].size() == 10);
    check_construction_failures(file);
}

TEST_CASE("spec/vectors/tool-strategies.json, the core alone, leaves out the profiles (#4414)") {
    const Json core = afd_test::load_vectors_for("tool-strategies.json");
    CHECK_FALSE(core.contains("contextTools"));
    CHECK_FALSE(core.contains("contexts"));
    for (const auto& command : core["commands"]) {
        CHECK_FALSE(command.contains("contexts"));
    }
    std::vector<std::string> ids;
    for (const auto& server : core["servers"]) {
        ids.push_back(server["id"].get<std::string>());
        CHECK_FALSE(server["config"].contains("contexts"));
        CHECK_FALSE(server["config"].contains("confirmations"));
        for (const auto& listed : server["lists"]) {
            CHECK_FALSE(listed.contains("context"));
            for (const auto& tool : strings(listed["tools"])) {
                CHECK(tool.rfind("afd-context-", 0) == std::string::npos);
            }
        }
        for (const auto& entry : server["calls"]) {
            CHECK(entry["tool"] != "note-delete");
        }
    }
    CHECK(ids == std::vector<std::string>{"no-contexts", "ttl", "cap"});
    // Only `context-tool` leaves: the other failures still run.
    const Json full = vectors();
    std::vector<std::string> kept;
    for (const auto& entry : full["constructionFailures"]) {
        if (entry["id"] != "context-tool") {
            kept.push_back(entry["id"].get<std::string>());
        }
    }
    std::vector<std::string> failures;
    for (const auto& entry : core["constructionFailures"]) {
        failures.push_back(entry["id"].get<std::string>());
    }
    CHECK(failures == kept);
    // The file on disk is not changed.
    CHECK(afd_test::load_vectors("tool-strategies.json") == full);
}

TEST_CASE("spec/vectors/tool-strategies.json, the core alone: servers (#4414)") {
    check_servers(afd_test::load_vectors_for("tool-strategies.json"));
}

TEST_CASE("spec/vectors/tool-strategies.json, the core alone: construction failures (#4414)") {
    check_construction_failures(afd_test::load_vectors_for("tool-strategies.json"));
}

TEST_CASE("H3: each first-class tool is the individual strategy's tool, field for field") {
    const Json file = vectors();
    for (const auto& entry : file["servers"]) {
        const std::string id = entry["id"].get<std::string>();
        CAPTURE(id);
        Json individual_config = entry["config"];
        individual_config["toolStrategy"] = "individual";
        individual_config.erase("firstClassTools");
        auto hybrid = build(file, entry["config"]);
        auto individual = build(file, individual_config);
        const Json hybrid_tools = list(*hybrid.server)["tools"];
        const Json individual_tools = list(*individual.server)["tools"];
        for (const auto& name : entry["config"]["firstClassTools"]) {
            CAPTURE(name.get<std::string>());
            Json mine;
            for (const auto& tool : hybrid_tools) {
                if (tool["name"] == name) {
                    mine = tool;
                }
            }
            Json theirs;
            for (const auto& tool : individual_tools) {
                if (tool["name"] == name) {
                    theirs = tool;
                }
            }
            REQUIRE(theirs.is_object());
            CHECK(mine == theirs);
        }
    }
}

TEST_CASE("H6 and H8: the hybrid server's discovery, afd-help and listChanged") {
    const Json file = vectors();
    const Json config = file["servers"][0]["config"];
    auto built = build(file, config);

    const Json discover = send(*built.server, "server/discover", {{"_meta", modern_meta(nullptr)}});
    CHECK(discover["capabilities"]["tools"]["listChanged"] == false);
    CHECK(discover["ttlMs"] == 300000);
    CHECK(discover["instructions"].get<std::string>().find(
              "The command tools listed are the common ones. Call afd-discover to find "
              "others, afd-detail for a schema, and afd-call to run one.") != std::string::npos);

    const Json help = call(*built.server, "afd-call", {{"command", "afd-help"}});
    REQUIRE(help["success"] == true);
    CHECK(help["data"]["toolStrategy"] == "hybrid");
    CHECK(help["data"]["firstClassTools"] == config["firstClassTools"]);
    const auto configured = strings(config["firstClassTools"]);
    for (const auto& command : help["data"]["commands"]) {
        const std::string name = command["name"].get<std::string>();
        CAPTURE(name);
        const bool first_class =
            std::find(configured.begin(), configured.end(), name) != configured.end();
        CHECK(command.contains("firstClass") == first_class);
        if (first_class) {
            CHECK(command["firstClass"] == true);
        }
    }

    // Another strategy reports neither field.
    Json grouped = config;
    grouped["toolStrategy"] = "grouped";
    grouped.erase("firstClassTools");
    auto other = build(file, grouped);
    const Json plain = call(*other.server, "afd-call", {{"command", "afd-help"}});
    CHECK(plain["data"]["toolStrategy"] == "grouped");
    CHECK_FALSE(plain["data"].contains("firstClassTools"));
    for (const auto& command : plain["data"]["commands"]) {
        CHECK_FALSE(command.contains("firstClass"));
    }
}

TEST_CASE("H4 on 2025: a session's context stack does not change the hybrid list") {
    const Json file = vectors();
    const Json& entry = file["servers"][0];
    auto built = build(file, entry["config"]);
    const auto legacy_response = [&](int id, std::string_view method, Json params) {
        return afd_test::send_rpc(*built.server,
                                  afd_test::rpc_request(method, std::move(params), id));
    };
    const auto legacy = [&](int id, std::string_view method, Json params) {
        return afd_test::rpc_result(legacy_response(id, method, std::move(params)));
    };
    legacy(0, "initialize", {{"protocolVersion", "2025-06-18"}, {"capabilities", Json::object()}});
    const auto expected = strings(entry["lists"][0]["tools"]);
    CHECK(names(legacy(1, "tools/list", Json::object())["tools"]) == expected);

    const Json entered = legacy(
        2, "tools/call", {{"name", "afd-context-enter"}, {"arguments", {{"context", "review"}}}});
    REQUIRE(entered["isError"] == false);
    CHECK(names(legacy(3, "tools/list", Json::object())["tools"]) == expected);
    // The first-class plan-draft stays listed but is outside the session's context.
    const Json result = afd_test::tool_text(
        legacy_response(4, "tools/call", {{"name", "plan-draft"}, {"arguments", Json::object()}}));
    CHECK(afd_test::member(result, {"error", "code"}) == "COMMAND_NOT_IN_CONTEXT");
}

TEST_CASE("the hybrid strategy is named hybrid") {
    CHECK(afd::mcp::tool_strategy_name(ToolStrategy::hybrid) == "hybrid");
}

TEST_CASE("afd-detail output schemas follow spec/vectors/detail-output-schema.json") {
    const auto vectors = afd_test::load_vectors("detail-output-schema.json");
    afd::CommandRegistry registry;
    Json schemas = Json::object();
    for (const auto& [name, size] : vectors.at("schemas").items()) {
        afd::CommandDefinition command{
            .name = name,
            .description = "Test",
            .handler = [](const Json&, afd::CommandContext&) { return afd::success(nullptr); },
            .expose = {.mcp = true}};
        if (!size.is_null()) {
            schemas[name] =
                Json{{"type", "string"},
                     {"description", "é" + std::string(size.get<std::size_t>() - 36, 'x')}};
            command.output_schema = schemas.at(name);
        }
        REQUIRE_FALSE(registry.register_command(std::move(command)));
    }
    auto server = StdioServer::create(registry, {});
    REQUIRE(server);
    for (const auto& row : vectors.at("cases")) {
        const auto answer = call(**server, "afd-detail", row.at("input"));
        if (row.contains("error")) {
            CHECK(answer.at("error").at("code") == row.at("error"));
            continue;
        }
        const auto& entries = answer.at("data");
        REQUIRE(entries.size() == row.at("expected").size());
        for (std::size_t i = 0; i < entries.size(); ++i) {
            const auto& entry = entries.at(i);
            const auto name = entry.at("name").get<std::string>();
            const auto& want = row.at("expected").at(i);
            CHECK(entry.contains("outputSchema") == (want == "full"));
            if (want == "full") {
                CHECK(entry.at("outputSchema") == schemas.at(name));
            }
            if (want == "full" || want == "absent") {
                CHECK_FALSE(entry.contains("outputSchemaOmitted"));
            } else {
                const Json retry{{"command", name}, {"includeOutputSchema", true}};
                const Json note{{"reason", want},
                                {"bytes", vectors.at("schemas").at(name)},
                                {"suggestion", "afd-detail " + retry.dump()}};
                CHECK(entry.at("outputSchemaOmitted") == note);
            }
        }
        if (row.contains("underBytes")) {
            CHECK(answer.dump().size() < row.at("underBytes").get<std::size_t>());
        }
    }
}

} // namespace hybrid_test
