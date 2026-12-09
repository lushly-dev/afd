// Single-command dispatch-order vectors (spec/dispatch.md, spec/vectors/dispatch.json).
#include "afd/afd.hpp"

#include "detail/exceptions.hpp"
#ifdef AFD_HAS_MCP_STDIO
#include "afd/mcp_stdio.hpp"
#endif

#include <algorithm>
#include <memory>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "vector_harness.hpp"
#include <doctest.h>

namespace dispatch_vectors {

afd::Interface interface_from(std::string_view name) {
    if (name == "palette") {
        return afd::Interface::palette;
    }
    if (name == "mcp") {
        return afd::Interface::mcp;
    }
    if (name == "cli") {
        return afd::Interface::cli;
    }
    return afd::Interface::agent;
}

afd::ActorKind actor_kind_from(std::string_view kind) {
    return afd::parse_actor_kind(kind).value_or(afd::ActorKind::agent);
}

struct Trace {
    std::vector<std::string> hooks;
    std::vector<std::pair<std::string, afd::Json>> on_command_calls;
    std::vector<std::string> on_error_messages;
};

struct BuiltRegistry {
    std::shared_ptr<afd::CommandRegistry> registry;
    std::shared_ptr<Trace> trace = std::make_shared<Trace>();
};

BuiltRegistry build_registry(const afd::Json& vectors, const afd::Json& test_case) {
    BuiltRegistry out;
    auto trace = out.trace;
    const auto& setup = vectors.at("setup");

    std::vector<afd::CommandDefinition> commands;
    for (const auto& spec : setup.at("commands")) {
        const std::string name = spec.at("name").get<std::string>();
        const std::string behavior = spec.at("behavior").get<std::string>();

        afd::CommandDefinition def{
            .name = name,
            .description = spec.at("description").get<std::string>(),
            .input_schema = spec.at("input"),
            .handler = [trace, behavior](const afd::Json& input,
                                         afd::CommandContext&) -> afd::CommandResult {
                trace->hooks.push_back("handler");
                if (behavior == "throw") {
#if AFD_HAS_EXCEPTIONS
                    throw std::runtime_error("secret handler failure");
#else
                    return afd::error(afd::error_codes::COMMAND_EXECUTION_ERROR,
                                      "An internal error occurred");
#endif
                }
                return afd::success(input);
            },
            .version = spec.at("version").get<std::string>(),
        };

        if (spec.contains("expose")) {
            const auto& ex = spec.at("expose");
            def.expose = afd::ExposeOptions{
                .palette = ex.value("palette", false),
                .mcp = ex.value("mcp", false),
                .agent = ex.value("agent", false),
                .cli = ex.value("cli", false),
            };
        }
        if (spec.contains("contexts")) {
            def.contexts = spec.at("contexts").get<std::vector<std::string>>();
        }
        if (spec.contains("confirmPrompt")) {
            def.confirm_prompt = spec.at("confirmPrompt").get<std::string>();
        }
        if (spec.value("approval", "") == "required") {
            def.approval = afd::ApprovalDecision::required;
        }
        commands.push_back(std::move(def));
    }

    afd::CommandRegistryOptions options;
    const bool middleware_throws = test_case.value("middleware", "") == "throw";
    const bool with_approval = test_case.value("withApprovalMiddleware", false);
    const bool on_command_throws = test_case.value("onCommandThrows", false);

    options.middleware.push_back(
        [trace, middleware_throws](std::string_view, const afd::Json&, afd::CommandContext&,
                                   const afd::Next& next) -> afd::CommandResult {
            trace->hooks.push_back("mw1:before");
            if (middleware_throws) {
#if AFD_HAS_EXCEPTIONS
                throw std::runtime_error("secret middleware failure");
#else
                return afd::error(afd::error_codes::COMMAND_EXECUTION_ERROR,
                                  "An internal error occurred");
#endif
            }
            auto result = next();
            trace->hooks.push_back("mw1:after");
            return result;
        });

    if (with_approval) {
        auto approval = afd::create_approval_middleware(
            {.secrets = {std::string(32, 'k')}, .commands = {commands.begin(), commands.end()}});
        REQUIRE(approval.has_value());
        options.middleware.push_back(std::move(*approval));
    }

    options.middleware.push_back([trace](std::string_view, const afd::Json&, afd::CommandContext&,
                                         const afd::Next& next) -> afd::CommandResult {
        trace->hooks.push_back("mw2:before");
        auto result = next();
        trace->hooks.push_back("mw2:after");
        return result;
    });

    options.on_command = [trace, on_command_throws](std::string_view name, const afd::Json& input,
                                                    const afd::CommandResult&) {
        trace->on_command_calls.emplace_back(std::string(name), input);
        if (on_command_throws) {
#if AFD_HAS_EXCEPTIONS
            throw std::runtime_error("onCommand boom");
#endif
        }
    };
    options.on_error = [trace](std::string_view message) {
        trace->on_error_messages.emplace_back(message);
    };

    if (test_case.value("withContextFields", false)) {
        for (const auto& field : setup.at("contextFields")) {
            afd::ContextField cf{
                .name = field.at("name").get<std::string>(),
                .schema = field.at("schema"),
                .required = field.value("required", false),
            };
            if (field.contains("meta")) {
                cf.meta = field.at("meta").get<std::string>();
            }
            options.context_fields.push_back(std::move(cf));
        }
    }

    auto created = afd::CommandRegistry::create(std::move(options));
    const std::string created_error = created.has_value() ? std::string{} : created.error();
    REQUIRE_MESSAGE(created.has_value(), created_error);
    out.registry = std::move(*created);

    for (auto& command : commands) {
        const auto reg_err = out.registry->register_command(std::move(command));
        REQUIRE_MESSAGE(!reg_err.has_value(), reg_err.value_or(""));
    }

    // setup.contextCommands "plain": the registry surface registers the context commands as plain
    // commands, with no tool surface and no bootstrap or help commands.
    if (test_case.at("surface") == "registry" && setup.value("contextCommands", "") == "plain") {
        std::vector<afd::ContextConfig> contexts;
        for (const auto& name : setup.at("contexts")) {
            contexts.push_back({.name = name.get<std::string>()});
        }
        const auto context_err = afd::register_context_commands(*out.registry, std::move(contexts));
        REQUIRE_MESSAGE(!context_err.has_value(), context_err.value_or(""));
    }

    return out;
}

// `expect.recovery`: the error's recovery as JSON, `null` for none (spec/recovery.md).
afd::Json recovery_json(const std::optional<afd::Recovery>& recovery) {
    return recovery ? afd::Json(*recovery) : afd::Json(nullptr);
}

std::optional<std::string> command_version_from(const afd::Json& vectors, std::string_view name) {
    for (const auto& spec : vectors.at("setup").at("commands")) {
        if (spec.at("name").get<std::string>() == name && spec.contains("version")) {
            return spec.at("version").get<std::string>();
        }
    }
    return std::nullopt;
}

/// The cases spec/registry.json's `parts` gives to the contexts, approvals and confirmations
/// profiles, which the core alone leaves out.
const std::vector<std::string> profile_cases{"out-of-context", "out-of-context-before-validation",
                                             "approval-required", "mcp-confirmation-required",
                                             "mcp-confirmation-acknowledged"};

/// Runs the file's registry cases; returns how many ran.
std::size_t run_registry_cases(const afd::Json& vectors) {
    std::size_t executed = 0;
    for (const auto& test_case : vectors.at("cases")) {
        if (test_case.at("surface") != "registry") {
            continue;
        }
        const std::string id = test_case.at("id").get<std::string>();
        CAPTURE(id);

#if !AFD_HAS_EXCEPTIONS
        if (test_case.value("middleware", "") == "throw" ||
            test_case.at("call").at("command") == "item-throw" ||
            test_case.value("onCommandThrows", false)) {
            continue;
        }
#endif

        auto built = dispatch_vectors::build_registry(vectors, test_case);
        const auto& call = test_case.at("call");

        afd::CommandContext ctx;
        if (call.contains("interface")) {
            ctx.surface = dispatch_vectors::interface_from(call.at("interface").get<std::string>());
        }
        if (call.contains("activeContext")) {
            ctx.active_context = call.at("activeContext").get<std::string>();
        }
        if (call.contains("traceId")) {
            ctx.trace_id = call.at("traceId").get<std::string>();
        }
        if (call.contains("actorKind")) {
            ctx.actor = afd::Actor{
                .kind = dispatch_vectors::actor_kind_from(call.at("actorKind").get<std::string>())};
        }
        if (call.contains("contextFields")) {
            for (const auto& [k, v] : call.at("contextFields").items()) {
                ctx.extra[k] = v;
            }
        }

        const auto result =
            built.registry->execute(call.at("command").get<std::string>(), call.at("input"), ctx);
        const auto& expected = test_case.at("expect");

        REQUIRE(expected.contains("success"));
        afd_test::expect_result(result, expected);
        if (expected.contains("recovery")) {
            REQUIRE(result.error.has_value());
            CHECK(dispatch_vectors::recovery_json(result.error->recovery) ==
                  expected.at("recovery"));
        }
        if (expected.contains("message")) {
            REQUIRE(result.error.has_value());
            CHECK(result.error->message == expected.at("message").get<std::string>());
        }

        const auto expected_hooks = expected.at("hooks").get<std::vector<std::string>>();
        CHECK(built.trace->hooks == expected_hooks);
        CHECK((!built.trace->on_command_calls.empty()) == expected.at("onCommand").get<bool>());
        if (expected.value("onCommandSeesRawInput", false)) {
            REQUIRE(!built.trace->on_command_calls.empty());
            CHECK(built.trace->on_command_calls.front().second == call.at("input"));
        }
        CHECK((!built.trace->on_error_messages.empty()) == expected.at("onError").get<bool>());

        if (expected.contains("stamped")) {
            REQUIRE(result.metadata.has_value());
            for (const auto& field : expected.at("stamped")) {
                const std::string name = field.get<std::string>();
                if (name == "executionTimeMs") {
                    CHECK(result.metadata->execution_time_ms.has_value());
                    CHECK(*result.metadata->execution_time_ms >= 0.0);
                } else if (name == "commandVersion") {
                    CHECK(result.metadata->command_version ==
                          dispatch_vectors::command_version_from(
                              vectors, call.at("command").get<std::string>()));
                } else if (name == "traceId") {
                    CHECK(result.metadata->trace_id ==
                          std::optional<std::string>(call.at("traceId").get<std::string>()));
                } else if (name == "actorKind") {
                    CHECK(
                        result.metadata->actor_kind ==
                        dispatch_vectors::actor_kind_from(call.at("actorKind").get<std::string>()));
                }
            }
        }
        ++executed;
    }
    return executed;
}

#ifdef AFD_HAS_MCP_STDIO
/// Runs the file's MCP cases; returns how many ran. Enforcing `confirmPrompt` is the
/// confirmations profile's, so the core alone leaves it off.
std::size_t run_mcp_cases(const afd::Json& vectors, bool core_alone) {
    std::size_t executed = 0;

    for (const auto& test_case : vectors.at("cases")) {
        if (test_case.at("surface") != "mcp") {
            continue;
        }
        const std::string id = test_case.at("id").get<std::string>();
        CAPTURE(id);

        auto built = dispatch_vectors::build_registry(vectors, test_case);
        auto server = afd::mcp::StdioServer::create(
            *built.registry, {.name = "dispatch-vectors",
                              .version = "1.0.0",
                              .confirmations = core_alone ? afd::mcp::ConfirmationMode::off
                                                          : afd::mcp::ConfirmationMode::enforce});
        REQUIRE(server.has_value());

        const auto& call = test_case.at("call");
        afd::Json args{{"command", call.at("command")}, {"input", call.at("input")}};
        if (call.contains("confirm")) {
            args["confirm"] = call.at("confirm");
        }
        const afd::Json result = afd_test::tool_text(afd_test::send_rpc(
            **server, afd_test::rpc_request("tools/call", {{"name", "afd-call"},
                                                           {"arguments", std::move(args)},
                                                           {"_meta", afd_test::modern_meta()}})));

        const auto& expected = test_case.at("expect");
        REQUIRE(expected.contains("success"));
        afd_test::expect_result(result, expected);
        if (expected.contains("recovery")) {
            // On the wire, no recovery is an absent member, never `null`.
            const auto& error = result.at("error");
            CHECK(error.value("recovery", afd::Json(nullptr)) == expected.at("recovery"));
            if (expected.at("recovery").is_null()) {
                CHECK_FALSE(error.contains("recovery"));
            }
        }
        const auto expected_hooks = expected.at("hooks").get<std::vector<std::string>>();
        CHECK(built.trace->hooks == expected_hooks);
        ++executed;
    }
    return executed;
}
#endif

} // namespace dispatch_vectors

TEST_CASE("single-command dispatch order matches spec/vectors/dispatch.json") {
    const afd::Json vectors = afd_test::load_vectors("dispatch.json");
    afd_test::expect_no_gap(vectors);
    const std::size_t executed = dispatch_vectors::run_registry_cases(vectors);
#if AFD_HAS_EXCEPTIONS
    CHECK(executed >= 16);
#else
    CHECK(executed >= 13);
#endif
}

TEST_CASE("spec/vectors/dispatch.json, the core alone, leaves out every profile case (#4414)") {
    const afd::Json full = afd_test::load_vectors("dispatch.json");
    const afd::Json core = afd_test::load_vectors_for("dispatch.json");
    const afd::Json& setup = core.at("setup");
    CHECK_FALSE(setup.contains("contexts"));
    CHECK_FALSE(setup.contains("contextCommands"));
    for (const auto& command : setup.at("commands")) {
        CHECK_FALSE(command.contains("contexts"));
    }
    for (const auto& test_case : core.at("cases")) {
        CHECK_FALSE(test_case.at("call").contains("activeContext"));
        const std::string id = test_case.at("id").get<std::string>();
        CHECK(std::find(dispatch_vectors::profile_cases.begin(),
                        dispatch_vectors::profile_cases.end(),
                        id) == dispatch_vectors::profile_cases.end());
    }
    CHECK(core.at("cases").size() ==
          full.at("cases").size() - dispatch_vectors::profile_cases.size());
    // The file on disk is not changed.
    CHECK(afd_test::load_vectors("dispatch.json") == full);
}

TEST_CASE("each core registry case keeps its result with the profiles' setup removed (#4414)") {
    const std::size_t executed =
        dispatch_vectors::run_registry_cases(afd_test::load_vectors_for("dispatch.json"));
#if AFD_HAS_EXCEPTIONS
    CHECK(executed >= 13);
#else
    CHECK(executed >= 10);
#endif
}

#ifdef AFD_HAS_MCP_STDIO
TEST_CASE("MCP dispatch-order cases match spec/vectors/dispatch.json") {
    CHECK(dispatch_vectors::run_mcp_cases(afd_test::load_vectors("dispatch.json"), false) >= 3);
}

TEST_CASE("each core MCP dispatch case keeps its result without confirmations (#4414)") {
    CHECK(dispatch_vectors::run_mcp_cases(afd_test::load_vectors_for("dispatch.json"), true) >= 1);
}
#endif

TEST_CASE("traceId vectors match spec/vectors/dispatch.json") {
    const afd::Json vectors = afd_test::load_vectors("dispatch.json");
    const afd::Json& section = vectors.at("traceId");
    const auto expected_len = section.at("format").at("length").get<std::size_t>();
    const bool non_zero = section.at("format").value("nonZero", false);

    const auto check_well_formed = [&](const std::string& trace) {
        CHECK(trace.size() == expected_len);
        bool has_non_zero = false;
        for (const char c : trace) {
            CHECK(((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')));
            if (c != '0') {
                has_non_zero = true;
            }
        }
        if (non_zero) {
            CHECK(has_non_zero);
        }
    };

    class ScriptedRandom final : public afd::RandomSource {
    public:
        explicit ScriptedRandom(std::vector<double> values) : values_(std::move(values)) {}
        double next() override { return values_.at(cursor_++); }

    private:
        std::vector<double> values_;
        std::size_t cursor_ = 0;
    };

    const auto& cases = section.at("cases");
    REQUIRE(cases.size() >= 6);

    for (const auto& test_case : cases) {
        const std::string id = test_case.at("id").get<std::string>();
        CAPTURE(id);
        const auto& run = test_case.at("run");
        const auto& expected = test_case.at("expect");
        const std::string kind = run.at("kind").get<std::string>();

        std::vector<double> draws;
        afd::CommandRegistry registry({.middleware = {afd::create_auto_trace_id_middleware()}});
        REQUIRE_FALSE(registry
                          .register_command({.name = "item-echo",
                                             .description = "Echo trace id",
                                             .handler =
                                                 [&](const afd::Json&, afd::CommandContext& ctx) {
                                                     if (kind == "batch-random") {
                                                         REQUIRE(ctx.random != nullptr);
                                                         draws.push_back(ctx.random->next());
                                                     }
                                                     return afd::success(afd::Json{
                                                         {"traceId", ctx.trace_id.value_or("")}});
                                                 },
                                             .expose = {.mcp = true}})
                          .has_value());

        std::vector<std::string> seen;
        std::optional<std::string> metadata_trace;

        if (kind == "calls") {
            const auto count = run.at("count").get<std::size_t>();
            for (std::size_t i = 0; i < count; ++i) {
                const auto res = registry.execute("item-echo");
                REQUIRE(res.success);
                const auto handler_trace = res.data->at("traceId").get<std::string>();
                REQUIRE(res.metadata.has_value());
                CHECK(res.metadata->trace_id == handler_trace);
                seen.push_back(handler_trace);
            }
        } else if (kind == "call") {
            afd::CommandContext ctx;
            ctx.trace_id = run.at("traceId").get<std::string>();
            const auto res = registry.execute("item-echo", afd::Json::object(), ctx);
            REQUIRE(res.success);
            const auto handler_trace = res.data->at("traceId").get<std::string>();
            REQUIRE(res.metadata.has_value());
            CHECK(res.metadata->trace_id == handler_trace);
            seen.push_back(handler_trace);
        } else if (kind == "batch" || kind == "batch-random") {
            const auto count = run.at("count").get<std::size_t>();
            afd::BatchRequest req;
            for (std::size_t i = 0; i < count; ++i) {
                req.commands.push_back({.command = "item-echo", .input = afd::Json::object()});
            }
            afd::CommandContext ctx;
            if (run.contains("traceId")) {
                ctx.trace_id = run.at("traceId").get<std::string>();
            }
            if (run.contains("random")) {
                ctx.random =
                    std::make_shared<ScriptedRandom>(run.at("random").get<std::vector<double>>());
            }
            const auto batch = registry.execute_batch(req, ctx);
            REQUIRE(batch.success);
            if (batch.metadata) {
                metadata_trace = batch.metadata->trace_id;
            }
            for (const auto& entry : batch.results) {
                seen.push_back(entry.result.data->at("traceId").get<std::string>());
            }
        } else if (kind == "pipeline") {
            const auto count = run.at("count").get<std::size_t>();
            afd::PipelineRequest req;
            if (run.contains("id")) {
                req.id = run.at("id").get<std::string>();
            }
            for (std::size_t i = 0; i < count; ++i) {
                req.steps.push_back({.command = "item-echo", .input = afd::Json::object()});
            }
            afd::CommandContext ctx;
            if (run.contains("traceId")) {
                ctx.trace_id = run.at("traceId").get<std::string>();
            }
            const auto pipe = afd::execute_pipeline(
                req,
                [&](std::string_view name, const afd::Json& input, afd::CommandContext& step_ctx) {
                    return registry.execute(name, input, step_ctx);
                },
                ctx);
            for (const auto& step : pipe.steps) {
                seen.push_back(step.data->at("traceId").get<std::string>());
            }
        } else {
            FAIL("unknown traceId vector kind: " << kind);
        }

        if (expected.contains("traceId")) {
            CHECK(seen == std::vector<std::string>{expected.at("traceId").get<std::string>()});
        }
        if (expected.contains("metadataTraceId")) {
            CHECK(metadata_trace ==
                  std::optional<std::string>(expected.at("metadataTraceId").get<std::string>()));
        }
        if (expected.value("metadataWellFormed", false)) {
            REQUIRE(metadata_trace.has_value());
            check_well_formed(*metadata_trace);
        }
        if (expected.value("metadataDistinctFromItems", false)) {
            REQUIRE(metadata_trace.has_value());
            for (const auto& trace : seen) {
                CHECK(trace != *metadata_trace);
            }
        }
        if (expected.value("wellFormed", false)) {
            for (const auto& trace : seen) {
                check_well_formed(trace);
            }
        }
        if (expected.contains("distinctIds")) {
            const std::set<std::string> unique(seen.begin(), seen.end());
            CHECK(unique.size() == expected.at("distinctIds").get<std::size_t>());
        }
        if (expected.contains("neverContains")) {
            for (const auto& trace : seen) {
                for (const auto& needle : expected.at("neverContains")) {
                    CHECK(trace.find(needle.get<std::string>()) == std::string::npos);
                }
            }
        }
        if (expected.contains("handlerDraws")) {
            CHECK(draws == expected.at("handlerDraws").get<std::vector<double>>());
        }
    }
}

#if defined(__EMSCRIPTEN__)
#include <emscripten.h>

TEST_CASE("emscripten catches host getRandomValues exceptions without unwinding wasm") {
    EM_ASM({
        globalThis.__afdOrigGetRandomValues =
            globalThis.crypto.getRandomValues.bind(globalThis.crypto);
        globalThis.crypto.getRandomValues = function() {
            throw new Error('simulated host entropy failure');
        };
    });

    int calls = 0;
    afd::CommandRegistry registry;
    REQUIRE_FALSE(registry
                      .register_command({.name = "item-echo",
                                         .description = "Echo",
                                         .handler =
                                             [&](const afd::Json&, afd::CommandContext&) {
                                                 ++calls;
                                                 return afd::success(afd::Json{{"ok", true}});
                                             }})
                      .has_value());

    const auto batch = afd::execute_batch(
        afd::BatchRequest{
            .commands = {afd::BatchCommand{.command = "item-echo", .input = afd::Json::object()}},
        },
        [&](std::string_view name, const afd::Json& input, afd::CommandContext& ctx) {
            return registry.execute(name, input, ctx);
        });
    const auto pipe = afd::execute_pipeline(
        afd::PipelineRequest{
            .steps = {afd::PipelineStep{.command = "item-echo", .input = afd::Json::object()}},
        },
        [&](std::string_view name, const afd::Json& input, afd::CommandContext& ctx) {
            return registry.execute(name, input, ctx);
        });

    EM_ASM({
        globalThis.crypto.getRandomValues = globalThis.__afdOrigGetRandomValues;
        delete globalThis.__afdOrigGetRandomValues;
    });

    CHECK(calls == 0);
    CHECK_FALSE(batch.success);
    REQUIRE(batch.error.has_value());
    CHECK(batch.error->code == afd::error_codes::COMMAND_EXECUTION_ERROR);
    REQUIRE(pipe.steps.size() == 1);
    CHECK(pipe.steps[0].status == afd::StepStatus::failure);
    REQUIRE(pipe.steps[0].error.has_value());
    CHECK(pipe.steps[0].error->code == afd::error_codes::COMMAND_EXECUTION_ERROR);
}
#endif
