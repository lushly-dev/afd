// The guard of an atomic batch's idempotency key (spec/atomic-batch.md, A13) beyond the shared
// vectors: running and crashed batches, a store that fails, the record's lifetime and which caller
// a refusal reaches (#5692). Also an entry that another call is still running (A14, #5938). Mirrors
// packages/server/src/atomic-batch-guard.test.ts.
#include "afd/afd.hpp"

#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include <doctest.h>

#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
#include <stdexcept>
#define ATOMIC_GUARD_EXCEPTIONS 1
#else
#define ATOMIC_GUARD_EXCEPTIONS 0
#endif

namespace atomic_guard_test {

constexpr std::int64_t ttl_ms = 100'000;
constexpr std::int64_t lease_ms = 1'000;

const afd::Actor alice{.kind = afd::ActorKind::human, .id = "alice"};
const afd::Actor bob{.kind = afd::ActorKind::human, .id = "bob"};

using Names = std::vector<std::string>;

afd::BatchRequest batch(const Names& names, std::optional<double> timeout = std::nullopt) {
    std::vector<afd::BatchCommand> commands;
    for (const auto& name : names) {
        commands.push_back({.command = name, .input = afd::Json::object()});
    }
    return {std::move(commands), afd::BatchOptions{.timeout = timeout, .atomic = true}};
}

const Names rolls_back{"credit-add", "always-fail"};

/// A registry whose commands record that they ran, on a clock the test moves.
struct Host {
    std::shared_ptr<afd::ManualClock> clock = afd::fixed_clock(1'000'000);
    Names ran;
    Names errors;
    /// Runs inside the named command's handler, before it answers.
    std::map<std::string, std::function<void(afd::CommandContext&)>> during;
    std::unique_ptr<afd::CommandRegistry> registry;

    explicit Host(std::shared_ptr<afd::IdempotencyStore> store = nullptr,
                  std::vector<afd::CommandMiddleware> middleware = {}, bool keyed = true,
                  std::optional<afd::Actor> default_actor = std::nullopt) {
        afd::CommandRegistryOptions options;
        options.clock = clock;
        options.actor = std::move(default_actor);
        options.middleware = std::move(middleware);
        options.on_error = [this](std::string_view message) { errors.emplace_back(message); };
        options.idempotency = afd::IdempotencyOptions{
            .store = std::move(store), .ttl_ms = ttl_ms, .lease_ms = lease_ms};
        registry = std::make_unique<afd::CommandRegistry>(std::move(options));
        add("credit-add", keyed, [] {
            afd::CommandResult result = afd::success(afd::Json::object());
            result.undo_command = "credit-remove";
            result.undo_args = afd::Json::object();
            return result;
        });
        add("credit-remove", keyed, [] { return afd::success(afd::Json::object()); });
        add("note-write", keyed, [] { return afd::success(afd::Json::object()); });
        add("always-fail", keyed, [] {
            return afd::failure(afd::create_error("CONFLICT", "No", {.suggestion = "Fix it"}));
        });
        add("always-busy", keyed, [] {
            return afd::failure(
                afd::create_error("BUSY", "Busy", {.suggestion = "Wait", .retryable = true}));
        });
    }

    void add(const std::string& name, bool keyed, std::function<afd::CommandResult()> answer,
             std::optional<afd::IdempotencySupport> idempotency = std::nullopt) {
        afd::CommandDefinition command{.name = name,
                                       .description = "Runs " + name,
                                       .handler =
                                           [this, name, answer = std::move(answer)](
                                               const afd::Json&, afd::CommandContext& context) {
                                               ran.push_back(name);
                                               if (const auto found = during.find(name);
                                                   found != during.end()) {
                                                   found->second(context);
                                               }
                                               return answer();
                                           },
                                       .mutation = true};
        if (keyed) {
            command.idempotency = afd::IdempotencySupport::keyed;
        }
        if (idempotency) {
            command.idempotency = idempotency;
        }
        REQUIRE_FALSE(registry->register_command(std::move(command)));
    }

    afd::BatchResult send(const afd::BatchRequest& request,
                          std::optional<afd::Actor> actor = std::nullopt,
                          const std::string& user = "") {
        afd::CommandContext context;
        context.idempotency_key = "order-1";
        context.actor = std::move(actor);
        if (!user.empty()) {
            context.extra = afd::Json{{"user", user}};
        }
        return registry->execute_batch(request, context);
    }
};

std::string code(const afd::BatchResult& result) {
    return result.error ? result.error->code : "";
}

std::string reason(const afd::BatchResult& result) {
    return result.error && result.error->details ? result.error->details->value("reason", "") : "";
}

/// Names the caller only from middleware, from a value the engine does not read.
afd::CommandResult auth(std::string_view, const afd::Json&, afd::CommandContext& context,
                        const afd::Next& next) {
    context.actor = context.extra.value("user", "") == "alice" ? alice : bob;
    return next();
}

/// A store that fails one operation on a guard's record, or whose `reserve` takes time.
class FaultyStore : public afd::IdempotencyStore {
public:
    explicit FaultyStore(std::string fails = "") : fails_(std::move(fails)) {}

    /// Advanced by 50 ms in each `reserve`, when set.
    std::shared_ptr<afd::ManualClock> slow;

    [[nodiscard]] std::size_t size() const { return inner_.size(); }

    afd::IdempotencyReserveOutcome reserve(const std::string& scope,
                                           const afd::IdempotencyReservationRequest& request,
                                           std::int64_t now) override {
        if (slow) {
            slow->advance(50);
        }
        if (fails("reserve", scope)) {
            return afd::IdempotencyReserveOutcome::store_failed("reserve failed");
        }
        return inner_.reserve(scope, request, now);
    }
    void complete(const std::string& scope, const std::string& reservation,
                  const afd::IdempotencySettlement& settlement) override {
        throw_for("complete", scope);
        inner_.complete(scope, reservation, settlement);
    }
    void release(const std::string& scope, const std::string& reservation) override {
        throw_for("release", scope);
        inner_.release(scope, reservation);
    }
    std::optional<afd::IdempotencyRecord> get(const std::string& scope, std::int64_t now) override {
        return inner_.get(scope, now);
    }

private:
    [[nodiscard]] bool fails(const std::string& operation, const std::string& scope) const {
        return fails_ == operation && scope.find(":atomic\"") != std::string::npos;
    }
    void throw_for([[maybe_unused]] const std::string& operation,
                   [[maybe_unused]] const std::string& scope) const {
#if ATOMIC_GUARD_EXCEPTIONS
        if (fails(operation, scope)) {
            throw std::runtime_error(operation + " failed");
        }
#endif
    }

    afd::InMemoryIdempotencyStore inner_;
    std::string fails_;
};

} // namespace atomic_guard_test

using namespace atomic_guard_test;

TEST_CASE("an atomic batch's key is refused after an undo that timed out (#5692)") {
    Host host;
    host.during["credit-remove"] = [&](afd::CommandContext&) { host.clock->advance(50); };
    const auto first = host.send(batch(rolls_back, 50));
    CHECK(first.summary.rolled_back == 0);
    CHECK(first.summary.not_rolled_back == Names{"cmd-0"});
    host.ran.clear();
    const auto second = host.send(batch(rolls_back, 50));
    CHECK(reason(second) == "rolled-back");
    CHECK(second.results.empty());
    CHECK(host.ran.empty());
}

TEST_CASE("a handler that keeps its own keys is not called again after a rollback (#5692)") {
    Host host(nullptr, {}, false);
    host.send(batch(rolls_back));
    host.ran.clear();
    CHECK(code(host.send(batch(rolls_back))) == "IDEMPOTENCY_KEY_REUSED");
    CHECK(host.ran.empty());
}

TEST_CASE("a rolled-back key outlives the last entry's record (#5692)") {
    Host host;
    host.during["credit-add"] = [&](afd::CommandContext&) { host.clock->advance(ttl_ms / 2.0); };
    host.send(batch(rolls_back));
    host.ran.clear();
    host.clock->advance(ttl_ms * 0.75);
    CHECK(reason(host.send(batch(rolls_back))) == "rolled-back");
    CHECK(host.ran.empty());
}

TEST_CASE("a repeat during an atomic batch's last entry undoes nothing (#5692)") {
    Host host;
    const auto request = batch({"credit-add", "note-write"}, 60'000);
    std::vector<afd::BatchResult> repeats;
    host.during["note-write"] = [&](afd::CommandContext&) {
        repeats.push_back(host.send(request));
        // The batch's timeout and the lease, to the millisecond, then past them.
        host.clock->set(1'000'000 + 60'000 + lease_ms);
        repeats.push_back(host.send(request));
        host.clock->set(1'000'000 + 60'000 + lease_ms + 1);
        repeats.push_back(host.send(request));
    };
    CHECK(host.send(request).success);
    REQUIRE(repeats.size() == 3);
    CHECK(code(repeats[0]) == "IDEMPOTENCY_IN_PROGRESS");
    CHECK(repeats[0].error->retryable == true);
    CHECK(repeats[0].results.empty());
    CHECK(code(repeats[1]) == "IDEMPOTENCY_IN_PROGRESS");
    CHECK(code(repeats[2]) == "OUTCOME_UNKNOWN");
    CHECK(host.ran == Names{"credit-add", "note-write"});
    // The batch succeeded, so its key answers from the entries' records again.
    CHECK(host.send(request).success);
    CHECK(host.ran == Names{"credit-add", "note-write"});
}

TEST_CASE("a store that cannot reserve an atomic batch's key runs nothing (#5692)") {
    Host host(std::make_shared<FaultyStore>("reserve"));
    const auto result = host.send(batch(rolls_back));
    CHECK(code(result) == "INTERNAL_ERROR");
    CHECK(result.error->retryable == true);
    CHECK(result.error->message.find("reserve failed") == std::string::npos);
    CHECK(host.errors == Names{"reserve failed"});
    CHECK(host.ran.empty());
}

#if ATOMIC_GUARD_EXCEPTIONS
TEST_CASE("a store that cannot settle an atomic batch's key still refuses the repeat (#5692)") {
    const std::vector<std::pair<std::string, Names>> cases{{"complete", rolls_back},
                                                           {"release", {"note-write"}}};
    for (const auto& [method, names] : cases) {
        CAPTURE(method);
        Host host(std::make_shared<FaultyStore>(method));
        host.send(batch(names));
        CHECK(host.errors == Names{method + " failed"});
        host.ran.clear();
        CHECK(code(host.send(batch(names))) == "IDEMPOTENCY_IN_PROGRESS");
        host.clock->advance(lease_ms + 1);
        CHECK(code(host.send(batch(names))) == "OUTCOME_UNKNOWN");
        CHECK(host.ran.empty());
    }
}
#endif

TEST_CASE("an atomic batch's key reserved after its deadline is given back (#5692)") {
    const auto store = std::make_shared<FaultyStore>();
    Host host(store);
    store->slow = host.clock;
    CHECK(code(host.send(batch({"note-write"}, 50))) == "BATCH_TIMEOUT");
    CHECK(host.ran.empty());
    CHECK(store->size() == 0);
}

TEST_CASE("an atomic batch's slow refusal after its deadline is BATCH_TIMEOUT (#5692)") {
    const auto store = std::make_shared<FaultyStore>();
    Host host(store);
    host.send(batch(rolls_back));
    store->slow = host.clock;
    CHECK(code(host.send(batch(rolls_back, 50))) == "BATCH_TIMEOUT");
}

#if ATOMIC_GUARD_EXCEPTIONS
TEST_CASE("a reserve hook that throws fails an atomic batch before any call (#5692)") {
    afd::ExecutorOptions options;
    options.validate_command = [](std::string_view, const afd::Json&, const afd::CommandContext&) {
        return std::optional<afd::CommandError>{};
    };
    options.reserve_batch = [](const afd::CommandContext&, std::optional<double>)
        -> std::optional<afd::AtomicBatchReservation> { throw std::runtime_error("no store"); };
    int calls = 0;
    const auto result = afd::execute_batch(
        batch({"note-write"}),
        [&](std::string_view, const afd::Json&, afd::CommandContext&) {
            ++calls;
            return afd::success(afd::Json::object());
        },
        {}, options);
    CHECK(code(result) == "COMMAND_EXECUTION_ERROR");
    CHECK(calls == 0);
}
#endif

TEST_CASE("a rolled-back key is refused to the registry's default actor (#5692)") {
    Host host(nullptr, {}, true, afd::Actor{.kind = afd::ActorKind::agent});
    host.send(batch(rolls_back));
    host.ran.clear();
    CHECK(reason(host.send(batch(rolls_back))) == "rolled-back");
    CHECK(host.ran.empty());
}

TEST_CASE("an atomic batch's key refuses only the caller that spent it (#5692)") {
    Host host;
    host.send(batch(rolls_back), alice);
    CHECK(code(host.send(batch(rolls_back), bob)) == "CONFLICT");
    CHECK(reason(host.send(batch(rolls_back), alice)) == "rolled-back");
}

TEST_CASE("no caller whom only middleware names is refused for another's batch (#5692)") {
    Host host(nullptr, {auth});
    std::optional<afd::BatchResult> meanwhile;
    host.during["always-fail"] = [&](afd::CommandContext&) {
        if (!meanwhile) {
            meanwhile = host.send(batch({"note-write"}), std::nullopt, "bob");
        }
    };
    host.send(batch(rolls_back), std::nullopt, "alice");
    REQUIRE(meanwhile);
    CHECK(meanwhile->success);
    CHECK(code(host.send(batch(rolls_back), std::nullopt, "bob")) == "CONFLICT");
}

TEST_CASE("no refusal is kept when no call of a batch got past middleware (#5692)") {
    const afd::CommandMiddleware cached = [](std::string_view name, const afd::Json&,
                                             afd::CommandContext&,
                                             const afd::Next& next) -> afd::CommandResult {
        if (name == "credit-add") {
            afd::CommandResult result = afd::success(afd::Json::object());
            result.undo_command = "credit-remove";
            return result;
        }
        if (name == "note-write") {
            return next();
        }
        return afd::failure(afd::create_error("RATE_LIMITED", "Slow down", {.suggestion = "Wait"}));
    };
    Host host(nullptr, {cached});
    CHECK(code(host.send(batch(rolls_back))) == "RATE_LIMITED");
    CHECK(host.send(batch({"note-write"})).success);
}

TEST_CASE("a handler that runs a command as someone else keeps the refusal (#5692)") {
    Host host;
    host.during["credit-add"] = [&](afd::CommandContext& context) {
        afd::CommandContext nested = context;
        nested.actor = bob;
        CHECK(host.registry->execute("note-write", afd::Json::object(), nested).success);
    };
    host.send(batch(rolls_back), alice);
    CHECK(reason(host.send(batch(rolls_back), alice)) == "rolled-back");
}

TEST_CASE("no caller middleware names is refused because of one it left unnamed (#5692)") {
    const afd::CommandMiddleware some = [](std::string_view, const afd::Json&,
                                           afd::CommandContext& context, const afd::Next& next) {
        if (context.extra.is_object() && context.extra.contains("user")) {
            context.actor = bob;
        }
        return next();
    };
    Host host(nullptr, {some});
    host.send(batch(rolls_back));
    CHECK(code(host.send(batch(rolls_back), std::nullopt, "bob")) == "CONFLICT");
    CHECK(reason(host.send(batch(rolls_back))) == "rolled-back");
}

TEST_CASE("middleware that runs one call as a service keeps the refusal (#5692)") {
    for (const std::string service_command : {"credit-remove", "always-fail"}) {
        CAPTURE(service_command);
        const afd::CommandMiddleware service =
            [service_command](std::string_view name, const afd::Json&, afd::CommandContext& context,
                              const afd::Next& next) {
                if (name == service_command) {
                    context.actor = afd::Actor{.kind = afd::ActorKind::service, .id = "ledger"};
                }
                return next();
            };
        Host host(nullptr, {service});
        host.send(batch(rolls_back), alice);
        host.ran.clear();
        CHECK(reason(host.send(batch(rolls_back), alice)) == "rolled-back");
        CHECK(host.ran.empty());
    }
}

TEST_CASE("middleware that runs a command as someone else keeps the refusal (#5692)") {
    const afd::CommandRegistry* registry = nullptr;
    const afd::CommandMiddleware audit = [&registry](std::string_view name, const afd::Json&,
                                                     afd::CommandContext& context,
                                                     const afd::Next& next) {
        if (name != "note-write") {
            afd::CommandContext nested = context;
            nested.actor = bob;
            CHECK(registry->execute("note-write", afd::Json::object(), nested).success);
        }
        return next();
    };
    Host host(nullptr, {audit});
    registry = host.registry.get();
    host.send(batch(rolls_back), alice);
    CHECK(reason(host.send(batch(rolls_back), alice)) == "rolled-back");
}

namespace atomic_guard_test {

/// Sends `names` as an ordinary batch and, once its last entry runs, an atomic batch of them.
/// Answers that batch's result.
afd::BatchResult while_last_runs(Host& host, const Names& names, std::int64_t wait = 0) {
    std::optional<afd::BatchResult> seen;
    bool entered = false;
    host.during[names.back()] = [&](afd::CommandContext&) {
        if (!entered) {
            entered = true;
            host.clock->advance(static_cast<double>(wait));
            seen = host.send(batch(names));
        }
    };
    afd::BatchRequest ordinary = batch(names);
    ordinary.options = std::nullopt;
    host.send(ordinary);
    host.during.clear();
    REQUIRE(seen);
    REQUIRE(seen->error);
    return *seen;
}

} // namespace atomic_guard_test

TEST_CASE("an entry running elsewhere is resumed by a repeat once it ends (#5938)") {
    struct Case {
        std::string last;
        std::string ends;
        std::size_t runs;
    };
    for (const auto& [last, ends, runs] :
         {Case{"note-write", "", 1}, Case{"always-fail", "CONFLICT", 1},
          Case{"always-busy", "BUSY", 2}}) {
        CAPTURE(last);
        Host host;
        const Names names{"credit-add", last};
        const auto stopped = while_last_runs(host, names);
        CHECK(code(stopped) == "IDEMPOTENCY_IN_PROGRESS");
        CHECK(stopped.error->retryable == true);
        CHECK(code(host.send(batch(names))) == ends);
        // The other call's credit is never undone.
        Names expected{"credit-add"};
        expected.insert(expected.end(), runs, last);
        CHECK(host.ran == expected);
    }
}

TEST_CASE("the other call's entries stay in place once its lease is over (#5938)") {
    Host host;
    const Names names{"credit-add", "note-write"};
    const auto late = while_last_runs(host, names, lease_ms + 1);
    CHECK(code(late) == "OUTCOME_UNKNOWN");
    CHECK(late.error->retryable == false);
    CHECK(late.summary.not_rolled_back == Names{"cmd-0"});
    CHECK(host.ran == names);
}

TEST_CASE("an entry running elsewhere is not retryable for a caller middleware names (#5938)") {
    Host host(nullptr, {auth});
    const Names names{"credit-add", "note-write"};
    const auto stopped = while_last_runs(host, names);
    CHECK(code(stopped) == "IDEMPOTENCY_IN_PROGRESS");
    CHECK(stopped.error->retryable == false);
    CHECK(stopped.summary.not_rolled_back == Names{"cmd-0"});
    CHECK(host.ran == names);
}

TEST_CASE("an entry running elsewhere is not retryable after a natural entry (#5938)") {
    Host host;
    host.add(
        "level-set", false, [] { return afd::success(afd::Json::object()); },
        afd::IdempotencySupport::natural);
    const auto stopped = while_last_runs(host, {"level-set", "note-write"});
    CHECK(code(stopped) == "IDEMPOTENCY_IN_PROGRESS");
    CHECK(stopped.error->retryable == false);
    CHECK(host.ran == Names{"level-set", "note-write", "level-set"});
}

TEST_CASE("only a keyed entry of a keyed batch stops without a rollback (#5938)") {
    struct Case {
        bool key;
        std::optional<afd::IdempotencySupport> declared;
        bool says;
        int undone;
    };
    for (const auto& [key, declared, says, undone] :
         {Case{true, afd::IdempotencySupport::keyed, true, 0}, Case{true, std::nullopt, true, 1},
          Case{true, std::nullopt, false, 1},
          Case{false, afd::IdempotencySupport::keyed, true, 1}}) {
        CAPTURE(key);
        CAPTURE(says);
        afd::ExecutorOptions options;
        options.validate_command = [](std::string_view, const afd::Json&,
                                      const afd::CommandContext&) {
            return std::optional<afd::CommandError>{};
        };
        if (says) {
            options.idempotency_of = [support = declared](std::string_view) { return support; };
        }
        afd::CommandContext context;
        if (key) {
            context.idempotency_key = "order-1";
        }
        const auto result = afd::execute_batch(
            batch({"credit", "held"}),
            [](std::string_view name, const afd::Json&, afd::CommandContext&) {
                if (name == "held") {
                    return afd::failure(
                        afd::create_error("IDEMPOTENCY_IN_PROGRESS", "Running",
                                          {.suggestion = "Wait", .retryable = true}));
                }
                afd::CommandResult done = afd::success(afd::Json::object());
                if (name == "credit") {
                    done.undo_command = "debit";
                }
                return done;
            },
            context, options);
        CHECK(code(result) == "IDEMPOTENCY_IN_PROGRESS");
        // A request without a key is answered as before: nothing is left to reconcile.
        CHECK(result.error->retryable == !key);
        CHECK(result.summary.rolled_back == undone);
    }
}

TEST_CASE("a keyed batch rolls back an entry whose extra metadata is not an object (#5938)") {
    Host host;
    host.add("credit-odd", true, [] {
        afd::CommandResult result = afd::success(afd::Json::object());
        result.undo_command = "credit-remove";
        result.metadata = afd::ResultMetadata{};
        result.metadata->extra = nullptr;
        return result;
    });
    const auto result = host.send(batch({"credit-odd", "always-fail"}));
    CHECK(code(result) == "CONFLICT");
    CHECK(result.summary.rolled_back == 1);
}

TEST_CASE("a replayed entry stays when only middleware names the caller (#5938)") {
    Host host(nullptr, {auth});
    afd::BatchRequest ordinary = batch(rolls_back);
    ordinary.options = std::nullopt;
    host.send(ordinary);
    const auto result = host.send(batch(rolls_back));
    CHECK(result.summary.rolled_back == 0);
    CHECK(result.summary.not_rolled_back == Names{"cmd-0"});
    CHECK(host.ran == rolls_back);
}
