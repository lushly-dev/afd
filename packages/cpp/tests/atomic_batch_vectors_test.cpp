#include "afd/afd.hpp"

#ifdef AFD_HAS_MCP_STDIO
#include "afd/mcp_stdio.hpp"
#endif

#include <atomic>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "vector_harness.hpp"
#include <doctest.h>

namespace atomic_batch_test {

struct Harness {
    std::shared_ptr<afd::CommandRegistry> registry;
    std::shared_ptr<std::vector<std::string>> executed =
        std::make_shared<std::vector<std::string>>();
    std::shared_ptr<std::vector<afd::Json>> idempotency_keys =
        std::make_shared<std::vector<afd::Json>>();
    std::shared_ptr<std::atomic<int>> active_concurrency = std::make_shared<std::atomic<int>>(0);
    std::shared_ptr<std::atomic<int>> peak_concurrency = std::make_shared<std::atomic<int>>(0);
    /// What the next `item-hold` handler does before it returns.
    std::shared_ptr<std::function<void()>> during = std::make_shared<std::function<void()>>();
};

Harness build_harness() {
    Harness h;
    auto approval_mw = afd::create_approval_middleware({.secrets = {std::string(32, 'a')}});
    REQUIRE(approval_mw.has_value());
    afd::CommandRegistryOptions reg_opts;
    reg_opts.middleware = {*approval_mw};
    reg_opts.idempotency = afd::IdempotencyOptions{};
    auto reg = afd::CommandRegistry::create(std::move(reg_opts));
    REQUIRE(reg.has_value());
    h.registry = std::move(*reg);

    const afd::Json name_schema = {
        {"type", "object"},
        {"properties", {{"name", {{"type", "string"}}}}},
        {"required", afd::Json::array({"name"})},
    };

    auto track = [executed = h.executed, keys = h.idempotency_keys, active = h.active_concurrency,
                  peak = h.peak_concurrency](const std::string& call,
                                             const afd::CommandContext& ctx) {
        const int cur = active->fetch_add(1) + 1;
        int prev = peak->load();
        while (cur > prev && !peak->compare_exchange_weak(prev, cur)) {
        }
        executed->push_back(call);
        if (ctx.idempotency_key && !ctx.idempotency_key->empty()) {
            keys->push_back(afd::Json{{"call", call}, {"key", *ctx.idempotency_key}});
        }
        active->fetch_sub(1);
    };

    const afd::ExposeOptions expose_mcp{.mcp = true};

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-create",
                     .description = "Create item with undo",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-create:" + name, ctx);
                             return afd::success(afd::Json{{"name", name}},
                                                 {.undo_command = "item-delete",
                                                  .undo_args = afd::Json{{"name", name}}});
                         },
                     .mutation = true,
                     .idempotency = afd::IdempotencySupport::keyed,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-delete",
                     .description = "Delete item",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-delete:" + name, ctx);
                             return afd::success(afd::Json{{"deleted", name}});
                         },
                     .mutation = true,
                     .idempotency = afd::IdempotencySupport::keyed,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-create-bad-undo",
                     .description = "Create item whose undo fails",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-create-bad-undo:" + name, ctx);
                             return afd::success(afd::Json{{"name", name}},
                                                 {.undo_command = "item-delete-fail",
                                                  .undo_args = afd::Json{{"name", name}}});
                         },
                     .mutation = true,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-delete-fail",
                     .description = "Failing undo",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-delete-fail:" + name, ctx);
                             return afd::failure(afd::create_error(
                                 afd::error_codes::COMMAND_EXECUTION_ERROR,
                                 "Undo failed for " + name,
                                 {.suggestion = "Reconcile manually", .retryable = false}));
                         },
                     .mutation = true,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-create-gated-undo",
                     .description = "Create item whose undo requires approval",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-create-gated-undo:" + name, ctx);
                             return afd::success(afd::Json{{"name", name}},
                                                 {.undo_command = "item-delete-gated",
                                                  .undo_args = afd::Json{{"name", name}}});
                         },
                     .mutation = true,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-delete-gated",
                     .description = "Approval-gated undo",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-delete-gated:" + name, ctx);
                             return afd::success(afd::Json{{"deleted", name}});
                         },
                     .mutation = true,
                     .expose = expose_mcp,
                     .approval = afd::ApprovalPolicy{afd::ApprovalDecision::required},
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-read",
                     .description = "Read-only command without undo",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-read:" + name, ctx);
                             return afd::success(afd::Json{{"name", name}});
                         },
                     .mutation = false,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-unset-no-undo",
                     .description = "Unset mutation command without undo",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-unset-no-undo:" + name, ctx);
                             return afd::success(afd::Json{{"name", name}});
                         },
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-fail",
                     .description = "Always fails",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-fail:" + name, ctx);
                             return afd::failure(
                                 afd::create_error(afd::error_codes::CONFLICT, "Failed on " + name,
                                                   {.suggestion = "Resolve conflict and retry"}));
                         },
                     .mutation = true,
                     .idempotency = afd::IdempotencySupport::keyed,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-refuse",
                     .description = "Relays a refusal nobody may retry",
                     .input_schema = name_schema,
                     .handler =
                         [track](const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-refuse:" + name, ctx);
                             return afd::failure(afd::create_error(
                                 afd::error_codes::IDEMPOTENCY_IN_PROGRESS, "Failed on " + name,
                                 {.suggestion = "Check the other call", .retryable = false}));
                         },
                     .mutation = true,
                     .idempotency = afd::IdempotencySupport::keyed,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(!h.registry
                 ->register_command({
                     .name = "item-fail-once",
                     .description = "First call fails with a retryable error",
                     .input_schema = name_schema,
                     .handler =
                         [track, failed = std::make_shared<std::atomic<bool>>(false)](
                             const afd::Json& input, afd::CommandContext& ctx) {
                             const std::string name = input.at("name").get<std::string>();
                             track("item-fail-once:" + name, ctx);
                             if (failed->exchange(true)) {
                                 return afd::success(afd::Json{{"name", name}});
                             }
                             return afd::failure(afd::create_error(
                                 afd::error_codes::SERVICE_UNAVAILABLE, "Unavailable for " + name,
                                 {.suggestion = "Try again", .retryable = true}));
                         },
                     .mutation = true,
                     .idempotency = afd::IdempotencySupport::keyed,
                     .expose = expose_mcp,
                 })
                 .has_value());

    REQUIRE(
        !h.registry
             ->register_command({
                 .name = "item-hold",
                 .description = "Still running while a call's `during` calls are sent",
                 .input_schema = name_schema,
                 .handler =
                     [track, during = h.during](const afd::Json& input, afd::CommandContext& ctx) {
                         const std::string name = input.at("name").get<std::string>();
                         track("item-hold:" + name, ctx);
                         if (const auto send = std::exchange(*during, nullptr)) {
                             send();
                         }
                         return afd::success(afd::Json{{"name", name}});
                     },
                 .mutation = true,
                 .idempotency = afd::IdempotencySupport::keyed,
                 .expose = expose_mcp,
             })
             .has_value());

    return h;
}

/// Runs `commands` as entries c0, c1, ... of one atomic batch on a fresh host.
afd::BatchResult run_atomic(const std::vector<std::string>& commands,
                            const std::optional<std::string>& key) {
    afd::Json entries = afd::Json::array();
    for (const auto& name : commands) {
        const std::string id = "c" + std::to_string(entries.size());
        entries.push_back(afd::Json{{"id", id}, {"command", name}, {"input", {{"name", id}}}});
    }
    afd::CommandContext ctx;
    ctx.idempotency_key = key;
    return build_harness().registry->execute_batch(
        afd::Json{{"commands", entries}, {"options", {{"atomic", true}}}}, ctx);
}

bool contains(const std::string& text, std::string_view part) {
    return text.find(part) != std::string::npos;
}

/// Runs one call of a sequence, and its `during` calls while its `item-hold` handler runs.
void run_sequence_call(const Harness& h, const afd::Json& call) {
    // What the call around this one has run so far, kept out of this call's list.
    const auto outer = std::exchange(*h.executed, {});
    if (call.contains("during")) {
        *h.during = [&h, &call] {
            for (const auto& inner : call.at("during")) {
                run_sequence_call(h, inner);
            }
        };
    }
    afd::CommandContext ctx;
    ctx.idempotency_key = call.at("idempotencyKey").get<std::string>();
    const afd::BatchResult result = h.registry->execute_batch(call.at("request"), ctx);
    CHECK(!*h.during);
    const auto& exp = call.at("expect");
    CHECK(result.success == exp.at("success").get<bool>());
    CHECK(result.results.size() ==
          exp.value("resultsLength", call.at("request").at("commands").size()));
    REQUIRE(result.error.has_value() == exp.contains("errorCode"));
    if (result.error) {
        CHECK(result.error->code == exp.at("errorCode").get<std::string>());
        CHECK(result.error->retryable == exp.at("retryable").get<bool>());
        const afd::Json details = result.error->details.value_or(afd::Json::object());
        CHECK(details.value("reason", "") == exp.value("errorReason", ""));
        CHECK(details.value("meta", "") == exp.value("errorMeta", ""));
        if (exp.contains("recovery")) {
            CHECK(afd::Json(*result.error).at("recovery") == exp.at("recovery"));
        }
        CHECK(contains(result.error->suggestion.value_or(""),
                       exp.at("suggestionContains").get<std::string>()));
    }
    CHECK(afd::Json(result).at("summary") == exp.at("summary"));
    CHECK(afd::Json(*h.executed) == exp.at("executed"));
    *h.executed = outer;
}

} // namespace atomic_batch_test

TEST_CASE("atomic-batch envelope rejection vectors (#276)") {
    const auto vectors = afd_test::load_vectors("atomic-batch.json");
    for (const auto& tc : vectors.at("envelopeRejections")) {
        CAPTURE(tc.at("id").get<std::string>());
        auto h = atomic_batch_test::build_harness();
        const afd::BatchResult result = h.registry->execute_batch(tc.at("request"));
        CHECK_FALSE(result.success);
        REQUIRE(result.error.has_value());
        CHECK(result.error->code == tc.at("expectCode").get<std::string>());
        CHECK(result.results.empty());
        CHECK(h.executed->empty());
    }
}

TEST_CASE("atomic-batch execution vectors (#276)") {
    const auto vectors = afd_test::load_vectors("atomic-batch.json");
    for (const auto& tc : vectors.at("execution")) {
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);
        auto h = atomic_batch_test::build_harness();
        afd::CommandContext ctx;
        if (tc.contains("idempotencyKey")) {
            ctx.idempotency_key = tc.at("idempotencyKey").get<std::string>();
        }
        const afd::BatchResult result = h.registry->execute_batch(tc.at("request"), ctx);
        const afd::Json wire = result;
        const auto& exp = tc.at("expect");

        CHECK(result.success == exp.at("success").get<bool>());
        if (exp.contains("errorCode")) {
            REQUIRE(result.error.has_value());
            CHECK(result.error->code == exp.at("errorCode").get<std::string>());
        }
        if (exp.contains("resultsLength")) {
            CHECK(result.results.size() == exp.at("resultsLength").get<std::size_t>());
        }
        if (exp.contains("skippedIndices")) {
            for (const auto& idx_val : exp.at("skippedIndices")) {
                const auto idx = idx_val.get<std::size_t>();
                REQUIRE(result.results[idx].result.error.has_value());
                CHECK(result.results[idx].result.error->code == afd::error_codes::COMMAND_SKIPPED);
                CHECK(result.results[idx].duration_ms == 0.0);
            }
        }
        if (exp.contains("peakConcurrency")) {
            CHECK(h.peak_concurrency->load() <= exp.at("peakConcurrency").get<int>());
        }
        CHECK(wire.at("summary") == exp.at("summary"));
        if (exp.contains("omitSummaryKeys")) {
            for (const auto& key : exp.at("omitSummaryKeys")) {
                CHECK_FALSE(wire.at("summary").contains(key.get<std::string>()));
            }
        }
        if (exp.contains("executed")) {
            std::vector<std::string> expected_exec;
            for (const auto& s : exp.at("executed")) {
                expected_exec.push_back(s.get<std::string>());
            }
            CHECK(*h.executed == expected_exec);
        }
        if (exp.contains("idempotencyKeys")) {
            std::vector<afd::Json> expected_keys;
            for (const auto& k : exp.at("idempotencyKeys")) {
                expected_keys.push_back(k);
            }
            CHECK(*h.idempotency_keys == expected_keys);
        }
    }
}

TEST_CASE("atomic-batch sequence vectors (#5692, #5938)") {
    const auto vectors = afd_test::load_vectors("atomic-batch.json");
    for (const auto& tc : vectors.at("sequences")) {
        CAPTURE(tc.at("id").get<std::string>());
        const auto h = atomic_batch_test::build_harness();
        for (const auto& call : tc.at("calls")) {
            atomic_batch_test::run_sequence_call(h, call);
        }
    }
}

TEST_CASE("atomic-batch retry advice after a keyed rollback (A13, #5692)") {
    using atomic_batch_test::contains;
    using atomic_batch_test::run_atomic;
    const std::string key = "req-advice";

    SUBCASE("the same batch without a key is unchanged") {
        const auto res = run_atomic({"item-create", "item-fail-once"}, std::nullopt);
        REQUIRE(res.error.has_value());
        CHECK(res.error->message ==
              "Atomic batch failed at c1 (item-fail-once): rolled back 1 prior command");
        CHECK(res.error->suggestion == "Try again");
        CHECK(res.error->retryable == true);
    }

    SUBCASE("a keyed batch stays retryable when no undo was started") {
        const auto first = run_atomic({"item-fail-once"}, key);
        REQUIRE(first.error.has_value());
        CHECK(first.error->suggestion == "Try again");
        CHECK(first.error->retryable == true);

        // The rollback stopped at an entry without an undo, before any undo call (A8).
        const auto stopped = run_atomic({"item-unset-no-undo", "item-fail-once"}, key);
        REQUIRE(stopped.error.has_value());
        CHECK(stopped.error->suggestion == "Check which entries are in effect, and send only the "
                                           "missing ones with a new idempotency key");
    }

    SUBCASE("a partial rollback names the entries to reconcile first") {
        // One undo fails, the other is refused for want of an approval.
        for (const std::string command : {"item-create-bad-undo", "item-create-gated-undo"}) {
            CAPTURE(command);
            const auto keyed = run_atomic({"item-create", command, "item-fail-once"}, key);
            REQUIRE(keyed.error.has_value());
            CHECK(keyed.summary.not_rolled_back == std::vector<std::string>{"c1", "c0"});
            CHECK(keyed.error->retryable == false);
            CHECK(contains(keyed.error->message, "reconcile c1, c0 first"));
            CHECK(contains(keyed.error->suggestion.value_or(""), "new idempotency key"));

            const auto unkeyed =
                run_atomic({"item-create", command, "item-fail-once"}, std::nullopt);
            REQUIRE(unkeyed.error.has_value());
            CHECK_FALSE(contains(unkeyed.error->message, "first"));
            CHECK(unkeyed.error->suggestion ==
                  "Reconcile entries not rolled back (c1, c0) before retrying");
        }
    }

    SUBCASE("uncertain outcomes ask for a new key") {
        const auto attempt = [&](double undo_ms, const std::string& trigger,
                                 const std::optional<std::string>& batch_key) {
            auto clock = std::make_shared<afd::ManualClock>(1000);
            afd::CommandRegistryOptions opts;
            opts.clock = clock;
            auto reg = afd::CommandRegistry::create(std::move(opts));
            REQUIRE(reg.has_value());
            const auto add = [&](const std::string& name, const afd::CommandHandler& handler) {
                REQUIRE(!(*reg)
                             ->register_command({
                                 .name = name,
                                 .description = "Test command",
                                 .handler = handler,
                                 .mutation = true,
                             })
                             .has_value());
            };
            add("item-make", [](const afd::Json&, afd::CommandContext&) {
                return afd::success(afd::Json::object(), {.undo_command = "item-undo",
                                                          .undo_args = afd::Json::object()});
            });
            add("item-undo", [clock, undo_ms](const afd::Json&, afd::CommandContext&) {
                clock->advance(undo_ms);
                return afd::success(afd::Json::object());
            });
            add("item-break", [trigger](const afd::Json&, afd::CommandContext&) {
                return afd::failure(afd::create_error(trigger, "Failed", {.retryable = true}));
            });
            afd::CommandContext ctx;
            ctx.idempotency_key = batch_key;
            return (*reg)->execute_batch(
                afd::Json{
                    {"commands",
                     afd::Json::array(
                         {{{"id", "c0"}, {"command", "item-make"}, {"input", afd::Json::object()}},
                          {{"id", "c1"},
                           {"command", "item-break"},
                           {"input", afd::Json::object()}}})},
                    {"options", {{"atomic", true}, {"timeout", 40}}},
                },
                ctx);
        };

        const auto timed_out = attempt(100, afd::error_codes::SERVICE_UNAVAILABLE, key);
        REQUIRE(timed_out.error.has_value());
        CHECK(timed_out.summary.not_rolled_back == std::vector<std::string>{"c0"});
        CHECK(timed_out.error->retryable == false);
        CHECK(contains(timed_out.error->message, "reconcile c0 first"));
        CHECK(contains(timed_out.error->suggestion.value_or(""), "new idempotency key"));

        for (const auto code :
             {afd::error_codes::COMMAND_CANCELLED, afd::error_codes::TIMEOUT,
              afd::error_codes::COMMAND_EXECUTION_ERROR, afd::error_codes::OUTCOME_UNKNOWN,
              afd::error_codes::IDEMPOTENCY_IN_PROGRESS}) {
            CAPTURE(code);
            const auto uncertain = attempt(0, std::string(code), key);
            REQUIRE(uncertain.error.has_value());
            CHECK(uncertain.summary.rolled_back == 1);
            CHECK(uncertain.error->retryable == false);
            CHECK(uncertain.error->suggestion ==
                  "Check whether c1 (item-break) took effect, then send the batch again with a new "
                  "idempotency key if nothing it did is still in effect");
        }

        const auto certain = attempt(0, afd::error_codes::SERVICE_UNAVAILABLE, key);
        REQUIRE(certain.error.has_value());
        CHECK(certain.error->suggestion ==
              "Resolve the failure in the result of c1 (item-break), then send the batch again "
              "with a new idempotency key");
        CHECK(certain.error->retryable == false);

        const auto unkeyed = attempt(0, afd::error_codes::TIMEOUT, std::nullopt);
        REQUIRE(unkeyed.error.has_value());
        CHECK(unkeyed.error->suggestion == "Fix the failing command and retry the atomic batch");
        CHECK(unkeyed.error->retryable == true);
    }
}

TEST_CASE("atomic-batch bare executor, unknown ordinary options, deadlines & cancellation (#276)") {
    SUBCASE("bare execute_batch without validator fails closed with UNSUPPORTED_OPTION") {
        std::vector<std::string> calls;
        const afd::BatchResult res = afd::execute_batch(
            afd::Json{
                {"commands",
                 afd::Json::array(
                     {{{"id", "c0"}, {"command", "item-create"}, {"input", {{"name", "a"}}}}})},
                {"options", {{"atomic", true}}},
            },
            [&](std::string_view name, const afd::Json&, afd::CommandContext&) {
                calls.emplace_back(name);
                return afd::success(afd::Json::object());
            });
        CHECK_FALSE(res.success);
        REQUIRE(res.error.has_value());
        CHECK(res.error->code == afd::error_codes::UNSUPPORTED_OPTION);
        CHECK(res.results.empty());
        CHECK(calls.empty());
    }

    SUBCASE("ordinary batch with unknown option behaves as on main (FM rule 5)") {
        auto h = atomic_batch_test::build_harness();
        const afd::BatchResult res = h.registry->execute_batch(afd::Json{
            {"commands",
             afd::Json::array(
                 {{{"id", "c0"}, {"command", "item-create"}, {"input", {{"name", "a"}}}}})},
            {"options", {{"maxFailures", 2}, {"futureOption", "ignored"}}},
        });
        CHECK(res.success);
        const afd::Json wire = res;
        CHECK_FALSE(wire.at("summary").contains("atomic"));
        CHECK_FALSE(wire.at("summary").contains("rolledBack"));
        CHECK_FALSE(wire.at("summary").contains("notRolledBack"));
        CHECK(*h.executed == std::vector<std::string>{"item-create:a"});
    }

    SUBCASE(
        "timed-out forward entry keeps BATCH_TIMEOUT and notes uncertain outcome (FM Addition 1)") {
        auto clock = std::make_shared<afd::ManualClock>(1000);
        afd::CommandRegistryOptions opts;
        opts.clock = clock;
        auto reg = afd::CommandRegistry::create(std::move(opts));
        REQUIRE(reg.has_value());
        std::vector<std::string> calls;
        REQUIRE(!(*reg)
                     ->register_command({
                         .name = "fast-create",
                         .description = "Fast",
                         .handler =
                             [&](const afd::Json&, afd::CommandContext&) {
                                 calls.emplace_back("fast-create");
                                 clock->advance(10);
                                 return afd::success(afd::Json{{"ok", true}},
                                                     {.undo_command = "fast-undo",
                                                      .undo_args = afd::Json::object()});
                             },
                         .mutation = true,
                     })
                     .has_value());
        REQUIRE(!(*reg)
                     ->register_command({
                         .name = "fast-undo",
                         .description = "Undo",
                         .handler =
                             [&](const afd::Json&, afd::CommandContext&) {
                                 calls.emplace_back("fast-undo");
                                 return afd::success(afd::Json{{"undone", true}});
                             },
                         .mutation = true,
                     })
                     .has_value());
        REQUIRE(!(*reg)
                     ->register_command({
                         .name = "slow-write",
                         .description = "Slow",
                         .handler =
                             [&](const afd::Json&, afd::CommandContext&) {
                                 calls.emplace_back("slow-write");
                                 clock->advance(100);
                                 return afd::success(afd::Json{{"late", true}});
                             },
                         .mutation = true,
                     })
                     .has_value());

        const afd::BatchResult res = (*reg)->execute_batch(afd::Json{
            {"commands",
             afd::Json::array(
                 {{{"id", "c0"}, {"command", "fast-create"}, {"input", afd::Json::object()}},
                  {{"id", "c1"}, {"command", "slow-write"}, {"input", afd::Json::object()}}})},
            {"options", {{"atomic", true}, {"timeout", 40}}},
        });
        CHECK_FALSE(res.success);
        REQUIRE(res.results.size() == 2);
        REQUIRE(res.results[1].result.error.has_value());
        CHECK(res.results[1].result.error->code == afd::error_codes::BATCH_TIMEOUT);
        REQUIRE(res.error.has_value());
        CHECK(res.error->code == afd::error_codes::BATCH_TIMEOUT);
        CHECK(res.reasoning.find("may still have taken effect") != std::string::npos);
        CHECK(res.error->retryable == false);
        CHECK(res.summary.atomic == true);
        CHECK(res.summary.rolled_back == 0);
        CHECK(res.summary.not_rolled_back == std::vector<std::string>{"c0"});
        CHECK(calls == std::vector<std::string>{"fast-create", "slow-write"});
    }

    SUBCASE("pre-cancelled and in-flight cancelled entry (FM Addition 1)") {
        auto h = atomic_batch_test::build_harness();
        afd::CancellationSource pre_cancel;
        pre_cancel.cancel();
        afd::CommandContext pre_ctx;
        pre_ctx.cancellation = pre_cancel.token();
        const afd::BatchResult pre = h.registry->execute_batch(
            afd::Json{
                {"commands",
                 afd::Json::array(
                     {{{"id", "c0"}, {"command", "item-create"}, {"input", {{"name", "a"}}}}})},
                {"options", {{"atomic", true}}},
            },
            pre_ctx);
        CHECK_FALSE(pre.success);
        REQUIRE(pre.error.has_value());
        CHECK(pre.error->code == afd::error_codes::COMMAND_CANCELLED);
        CHECK(pre.results.empty());
        CHECK(h.executed->empty());

        auto reg = afd::CommandRegistry::create({});
        REQUIRE(reg.has_value());
        afd::CancellationSource mid_cancel;
        REQUIRE(!(*reg)
                     ->register_command({
                         .name = "cancel-write",
                         .description = "Cancel",
                         .handler =
                             [&](const afd::Json&, afd::CommandContext&) {
                                 mid_cancel.cancel();
                                 return afd::failure(afd::create_error(
                                     afd::error_codes::COMMAND_CANCELLED, "Cancelled in flight",
                                     {.suggestion = "Check state", .retryable = false}));
                             },
                         .mutation = true,
                     })
                     .has_value());
        afd::CommandContext mid_ctx;
        mid_ctx.cancellation = mid_cancel.token();
        const afd::BatchResult mid = (*reg)->execute_batch(
            afd::Json{
                {"commands", afd::Json::array({{{"id", "c0"},
                                                {"command", "cancel-write"},
                                                {"input", afd::Json::object()}}})},
                {"options", {{"atomic", true}}},
            },
            mid_ctx);
        CHECK_FALSE(mid.success);
        REQUIRE(mid.results[0].result.error.has_value());
        CHECK(mid.results[0].result.error->code == afd::error_codes::COMMAND_CANCELLED);
        REQUIRE(mid.error.has_value());
        CHECK(mid.error->code == afd::error_codes::COMMAND_CANCELLED);
        CHECK(mid.reasoning.find("may still have taken effect") != std::string::npos);
        CHECK(mid.error->retryable == false);
    }

    SUBCASE("cpp_supported_profiles advertises atomic-batch 1.0") {
        const auto ver = afd::supported_profile_version("atomic-batch");
        REQUIRE(ver.has_value());
        CHECK(*ver == "1.0");
    }
}

#ifdef AFD_HAS_MCP_STDIO
TEST_CASE("atomic-batch MCP stdio advertisement and confirmation enforcement on undo (#276)") {
    auto reg = afd::CommandRegistry::create({});
    REQUIRE(reg.has_value());
    std::vector<std::string> calls;
    const afd::ExposeOptions mcp{.mcp = true};
    REQUIRE(!(*reg)
                 ->register_command({
                     .name = "item-create",
                     .description = "Create",
                     .handler =
                         [&](const afd::Json&, afd::CommandContext&) {
                             calls.emplace_back("create");
                             return afd::success(afd::Json{{"ok", true}},
                                                 {.undo_command = "item-undo-confirm",
                                                  .undo_args = afd::Json::object()});
                         },
                     .mutation = true,
                     .expose = mcp,
                 })
                 .has_value());
    REQUIRE(!(*reg)
                 ->register_command({
                     .name = "item-undo-confirm",
                     .description = "Confirm undo",
                     .handler =
                         [&](const afd::Json&, afd::CommandContext&) {
                             calls.emplace_back("undo-confirm");
                             return afd::success(afd::Json{{"undone", true}});
                         },
                     .mutation = true,
                     .confirm_prompt = "Confirm undo?",
                     .expose = mcp,
                 })
                 .has_value());
    REQUIRE(!(*reg)
                 ->register_command({
                     .name = "item-fail",
                     .description = "Fail",
                     .handler =
                         [&](const afd::Json&, afd::CommandContext&) {
                             calls.emplace_back("fail");
                             return afd::failure(afd::create_error(
                                 afd::error_codes::CONFLICT, "boom", {.suggestion = "retry"}));
                         },
                     .mutation = true,
                     .expose = mcp,
                 })
                 .has_value());

    afd::mcp::StdioServerOptions srv_opts;
    srv_opts.name = "atomic-stdio";
    srv_opts.version = "1.0.0";
    srv_opts.confirmations = afd::mcp::ConfirmationMode::enforce;
    auto created = afd::mcp::StdioServer::create(**reg, std::move(srv_opts));
    REQUIRE(created.has_value());
    auto& server = **created;

    const auto discover =
        server.handle_message(R"({"jsonrpc":"2.0","id":1,"method":"server/discover","params":{}})");
    REQUIRE(discover.has_value());
    const auto discover_json = afd::parse_bounded(*discover);
    REQUIRE(discover_json.has_value());
    const auto& contract = discover_json->at("result").at("_meta").at("dev.afd/contract");
    CHECK(contract.at("profiles").at("atomic-batch").at("version") == "1.0");

    const auto list_res =
        server.handle_message(R"({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}})");
    REQUIRE(list_res.has_value());
    const auto list_json = afd::parse_bounded(*list_res);
    REQUIRE(list_json.has_value());
    bool found_atomic_prop = false;
    for (const auto& tool : list_json->at("result").at("tools")) {
        if (tool.at("name") == "afd-batch") {
            const auto& props =
                tool.at("inputSchema").at("properties").at("options").at("properties");
            found_atomic_prop =
                props.contains("atomic") && props.at("atomic").at("type") == "boolean";
        }
    }
    CHECK(found_atomic_prop);

    const auto call_res = server.handle_message(
        R"({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"afd-batch","arguments":{"commands":[{"id":"c0","command":"item-create","input":{}},{"id":"c1","command":"item-fail","input":{}}],"options":{"atomic":true},"meta":{"dev.afd/idempotencyKey":"req-refused"}}}})");
    REQUIRE(call_res.has_value());
    const auto call_json = afd::parse_bounded(*call_res);
    REQUIRE(call_json.has_value());
    const auto& sc = call_json->at("result").at("structuredContent");
    CHECK(sc.at("success") == false);
    CHECK(sc.at("summary").at("atomic") == true);
    CHECK(sc.at("summary").at("rolledBack") == 0);
    CHECK(sc.at("summary").at("notRolledBack") == afd::Json::array({"c0"}));
    // An undo the confirmation check refused was started, so its key is spent (A7, A13).
    CHECK(atomic_batch_test::contains(sc.at("error").at("suggestion").get<std::string>(),
                                      "new idempotency key"));
    CHECK(calls == std::vector<std::string>{"create", "fail"});

    // Pre-execution limit refusal stamps A2 atomic summary fields.
    afd::CommandRegistryOptions small_opts;
    small_opts.max_batch_size = 1;
    auto small_reg = afd::CommandRegistry::create(std::move(small_opts));
    REQUIRE(small_reg.has_value());
    const afd::BatchResult limited =
        (*small_reg)
            ->execute_batch(afd::Json{
                {"commands", afd::Json::array({{{"command", "a"}}, {{"command", "b"}}})},
                {"options", {{"atomic", true}}},
            });
    CHECK_FALSE(limited.success);
    CHECK(limited.summary.atomic == true);
    CHECK(limited.summary.rolled_back == 0);
    REQUIRE(limited.summary.not_rolled_back.has_value());
    CHECK(limited.summary.not_rolled_back->empty());

    // Unexposed undo command with confirm_prompt must not leak its prompt text in check_undo.
    REQUIRE(!(*reg)
                 ->register_command({
                     .name = "item-create-private-undo",
                     .description = "Points to unexposed undo",
                     .handler =
                         [&](const afd::Json&, afd::CommandContext&) {
                             return afd::success(afd::Json{{"ok", true}},
                                                 {.undo_command = "secret-private-undo",
                                                  .undo_args = afd::Json::object()});
                         },
                     .mutation = true,
                     .expose = mcp,
                 })
                 .has_value());
    REQUIRE(!(*reg)
                 ->register_command({
                     .name = "secret-private-undo",
                     .description = "Private undo",
                     .handler =
                         [&](const afd::Json&, afd::CommandContext&) {
                             return afd::success(afd::Json{{"ok", true}});
                         },
                     .mutation = true,
                     .confirm_prompt = "TOP_SECRET_PROMPT_LEAK",
                     .expose = afd::ExposeOptions{.mcp = false},
                 })
                 .has_value());
    const auto leak_res = server.handle_message(
        R"({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"afd-batch","arguments":{"commands":[{"id":"c0","command":"item-create-private-undo","input":{}},{"id":"c1","command":"item-fail","input":{}}],"options":{"atomic":true}}}})");
    REQUIRE(leak_res.has_value());
    CHECK(leak_res->find("TOP_SECRET_PROMPT_LEAK") == std::string::npos);
    const auto leak_json = afd::parse_bounded(*leak_res);
    REQUIRE(leak_json.has_value());
    const auto& leak_sc = leak_json->at("result").at("structuredContent");
    CHECK(leak_sc.at("error").at("details").at("rollbackError").at("code") ==
          afd::error_codes::COMMAND_NOT_FOUND);
}
#endif
