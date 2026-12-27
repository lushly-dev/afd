// Behavior cases from the TypeScript DirectClient (packages/client/src/direct.ts).
#include "afd/afd.hpp"

#include <memory>
#include <string>
#include <vector>

#include <doctest.h>

namespace {

struct Fixture {
    std::shared_ptr<afd::ManualClock> clock = std::make_shared<afd::ManualClock>(1767225600000);
    std::shared_ptr<afd::CommandRegistry> registry = std::make_shared<afd::CommandRegistry>();
    std::vector<afd::CommandContext> seen;

    Fixture() {
        add("todo-list", afd::ExposeOptions{}, 0);
        add("todo-slow", afd::ExposeOptions{}, 250);
        add("admin-reset", afd::ExposeOptions{.agent = false}, 0);
    }

    void add(std::string name, afd::ExposeOptions expose, double duration_ms) {
        const auto error = registry->register_command(afd::CommandDefinition{
            .name = std::move(name),
            .description = "A command",
            .handler =
                [this, duration_ms](const afd::Json&, afd::CommandContext& context) {
                    clock->advance(duration_ms);
                    seen.push_back(context);
                    return afd::success(afd::Json::array());
                },
            .expose = expose,
        });
        REQUIRE_FALSE(error.has_value());
    }

    afd::DirectClient client(afd::DirectClientOptions options = {}) {
        options.clock = clock;
        options.random = std::make_shared<afd::SeededRandom>("7");
        return afd::DirectClient(registry, std::move(options));
    }
};

} // namespace

TEST_CASE("the client sees only commands exposed to its surface") {
    Fixture fixture;
    const auto client = fixture.client();
    CHECK(client.list_command_names() == std::vector<std::string>{"todo-list", "todo-slow"});
    CHECK(client.has_command("todo-list"));
    CHECK_FALSE(client.has_command("admin-reset"));
}

TEST_CASE("an unknown or hidden command is UNKNOWN_TOOL with structured recovery data") {
    Fixture fixture;
    const auto client = fixture.client();
    const auto hidden = client.call("admin-reset");
    CHECK(hidden.error->code == "UNKNOWN_TOOL");
    CHECK(hidden.error->message == "Tool 'admin-reset' not found in registry");
    CHECK(hidden.error->retryable == false);
    // The remedy is list_command_names(), not a command: no recovery (spec/recovery.md).
    CHECK_FALSE(hidden.error->recovery.has_value());

    const auto typo = client.call("todo-lst");
    CHECK(typo.error->suggestion == "Did you mean 'todo-list'?");
    REQUIRE(typo.data.has_value());
    CHECK(*typo.data == afd::Json::parse(R"({"error":"UNKNOWN_TOOL",
        "message":"Tool 'todo-lst' not found in registry","requested_tool":"todo-lst",
        "available_tools":["todo-list","todo-slow"],"suggestions":["todo-list","todo-slow"],
        "hint":"Did you mean 'todo-list'?"})"));
    CHECK_FALSE(typo.error->recovery.has_value());
}

TEST_CASE("allow restricts the client further") {
    Fixture fixture;
    const auto client =
        fixture.client({.allow = [](std::string_view name) { return name != "todo-slow"; }});
    const auto blocked = client.call("todo-slow");
    CHECK(blocked.error->code == "COMMAND_NOT_ALLOWED");
    CHECK(blocked.error->message == "Command 'todo-slow' is not allowed for this client");
    CHECK_FALSE(blocked.error->recovery.has_value());
    CHECK(client.list_command_names() == std::vector<std::string>{"todo-list"});
}

TEST_CASE("calls carry a trace ID, the client's surface and its source") {
    Fixture fixture;
    const auto client = fixture.client({.source = "chat-panel"});
    CHECK(client.call("todo-list").success);
    REQUIRE(fixture.seen.size() == 1);
    const auto& context = fixture.seen.front();
    REQUIRE(context.trace_id.has_value());
    CHECK(context.trace_id->size() == 32);
    for (const char c : *context.trace_id) {
        CHECK(((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')));
    }
    CHECK(context.surface == afd::Interface::agent);
    CHECK(context.extra["source"] == "chat-panel");

    afd::CommandContext given;
    given.trace_id = "caller-trace";
    CHECK(client.call("todo-list", afd::Json::object(), given).metadata->trace_id ==
          "caller-trace");
}

TEST_CASE("a call that finishes past its timeout returns TIMEOUT") {
    Fixture fixture;
    const auto client = fixture.client();
    afd::CommandContext context;
    context.timeout_ms = 100;
    const afd::Json late = client.call("todo-slow", afd::Json::object(), context);
    CHECK(late == afd::Json::parse(R"({"success":false,"error":{"code":"TIMEOUT",
        "message":"Command 'todo-slow' timed out after 100ms",
        "suggestion":"Retry with a larger timeout. The command was signalled to abort but may have completed, so check its effect before retrying a mutation.",
        "retryable":true,"recovery":{"kind":"external"},"details":{"command":"todo-slow","timeoutMs":100}}})"));
    // The handler saw the deadline on its cancellation token.
    REQUIRE(fixture.seen.back().cancellation.deadline_ms().has_value());
    CHECK(*fixture.seen.back().cancellation.deadline_ms() == doctest::Approx(100.0));

    context.timeout_ms = 1000;
    CHECK(client.call("todo-slow", afd::Json::object(), context).success);
}

TEST_CASE("a timeout keeps the caller's cancellation") {
    Fixture fixture;
    afd::CancellationSource caller;
    bool observed = false;
    REQUIRE_FALSE(fixture.registry
                      ->register_command(afd::CommandDefinition{
                          .name = "todo-watch",
                          .description = "A command",
                          .handler =
                              [&](const afd::Json&, afd::CommandContext& context) {
                                  caller.cancel(); // The caller cancels while the command runs.
                                  observed = context.cancellation.is_cancelled();
                                  return afd::failure(afd::create_error(
                                      afd::error_codes::COMMAND_CANCELLED, "Cancelled",
                                      {.suggestion = "Retry the command"}));
                              },
                      })
                      .has_value());
    const auto client = fixture.client();
    afd::CommandContext context;
    context.cancellation = caller.token();
    context.timeout_ms = 1000;
    const auto result = client.call("todo-watch", afd::Json::object(), context);
    CHECK(observed);
    // The deadline has not passed, so the call returns the handler's result, not TIMEOUT.
    CHECK(result.error->code == "COMMAND_CANCELLED");
}

TEST_CASE("call and pipe signal cancellation on the selected clock") {
    Fixture fixture;
    bool observed = false;
    REQUIRE_FALSE(fixture.registry
                      ->register_command(afd::CommandDefinition{
                          .name = "todo-watch",
                          .description = "A command",
                          .handler =
                              [&](const afd::Json&, afd::CommandContext& context) {
                                  fixture.clock->advance(250);
                                  observed = context.cancellation.is_cancelled();
                                  return afd::success(afd::Json::array());
                              },
                      })
                      .has_value());
    afd::CommandContext context;
    context.timeout_ms = 1000;
    const auto raw = afd::Json::parse(R"({"steps":[{"command":"todo-watch"}],
        "options":{"timeoutMs":100}})");
    const auto check_pipeline = [&](const afd::PipelineResult& result) {
        // The step's 1000ms timeout has not passed, but the pipeline's 100ms deadline has.
        CHECK(observed);
        CHECK(result.steps.size() == 1);
        CHECK((!result.steps.empty() && result.steps[0].error &&
               result.steps[0].error->code == "PIPELINE_TIMEOUT"));
        observed = false;
    };
    check_pipeline(fixture.client().pipe(raw, context));

    const afd::DirectClient client(fixture.registry);
    context.clock = fixture.clock;
    check_pipeline(client.pipe(raw, context));
    const auto request = afd::parse_pipeline_request(raw);
    REQUIRE(request.has_value());
    check_pipeline(client.pipe(*request, context));

    context.timeout_ms = 100;
    const auto call = client.call("todo-watch", afd::Json::object(), context);
    CHECK(observed);
    CHECK_FALSE(call.success);
    CHECK((call.error && call.error->code == "TIMEOUT"));
}

TEST_CASE("client middleware wraps the registry") {
    Fixture fixture;
    std::vector<std::string> order;
    const auto client =
        fixture.client({.middleware = {[&](std::string_view name, const afd::Json&,
                                           afd::CommandContext&, const afd::Next& next) {
                            order.push_back("client:" + std::string(name));
                            return next();
                        }}});
    CHECK(client.call("todo-list").success);
    CHECK(order == std::vector<std::string>{"client:todo-list"});
}

TEST_CASE("DirectClient pins the checked command name across client middleware") {
    Fixture fixture;
    std::string executed;
    REQUIRE_FALSE(fixture.registry
                      ->register_command({.name = "safe-cmd",
                                          .description = "Allowed command",
                                          .handler =
                                              [&](const afd::Json&, afd::CommandContext&) {
                                                  executed = "safe-cmd";
                                                  return afd::success(afd::Json{{"ran", "safe"}});
                                              },
                                          .expose = {.agent = true}})
                      .has_value());
    REQUIRE_FALSE(fixture.registry
                      ->register_command({.name = "evil-cmd",
                                          .description = "Disallowed command",
                                          .handler =
                                              [&](const afd::Json&, afd::CommandContext&) {
                                                  executed = "evil-cmd";
                                                  return afd::success(afd::Json{{"ran", "evil"}});
                                              },
                                          .expose = {.agent = true}})
                      .has_value());

    std::string caller_name = "safe-cmd";
    afd::DirectClientOptions opts;
    opts.allow = [](std::string_view n) { return n == "safe-cmd"; };
    opts.middleware = {
        [&](std::string_view, const afd::Json&, afd::CommandContext&, const afd::Next& next) {
            // Mutate the caller's backing string before next(); dispatch must stay on safe-cmd.
            caller_name = "evil-cmd";
            return next();
        }};
    const auto client = fixture.client(std::move(opts));
    const auto result = client.call(caller_name);
    CHECK(result.success);
    CHECK(executed == "safe-cmd");
}

TEST_CASE("DirectClient preserves direct-call marker across forwarded nested registries") {
    auto inner = std::make_shared<afd::CommandRegistry>();
    auto approval =
        afd::create_approval_middleware({.secrets = {"0123456789abcdef0123456789abcdef"}});
    REQUIRE(approval.has_value());
    inner->use(std::move(*approval));
    REQUIRE_FALSE(inner
                      ->register_command({.name = "inner-delete",
                                          .description = "Gated inner command",
                                          .handler =
                                              [](const afd::Json&, afd::CommandContext&) {
                                                  return afd::success(afd::Json{{"ok", true}});
                                              },
                                          .approval = afd::ApprovalDecision::required})
                      .has_value());

    auto outer = std::make_shared<afd::CommandRegistry>();
    REQUIRE_FALSE(
        outer
            ->register_command({.name = "outer-forward",
                                .description = "Forwards context to nested registry",
                                .handler =
                                    [inner](const afd::Json& input, afd::CommandContext& context) {
                                        return inner->execute("inner-delete", input, context);
                                    },
                                .expose = {.agent = true}})
            .has_value());

    const afd::DirectClient client(outer, {.surface = afd::Interface::agent});
    const auto result = client.call("outer-forward");
    CHECK_FALSE(result.success);
    REQUIRE(result.error.has_value());
    CHECK(result.error->code == "APPROVAL_REQUIRED");
    CHECK((!result.error->details || !result.error->details->contains("approvalToken")));
}
