// MCP resource subscriptions (`spec/resource-subscriptions.md`, RS1-RS6, stdio scope):
// specification-authored vectors (`spec/vectors/resource-subscriptions.json`, skipping HTTP-only
// cases per RS6) plus live dual-era stdio transport, audience isolation, hook precedence,
// fail-closed error handling, cancellation, disconnect cleanup, and slow-reader overflow tests.
#include "afd/afd.hpp"
#include "afd/mcp_stdio.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <istream>
#include <memory>
#include <mutex>
#include <optional>
#include <ostream>
#include <sstream>
#include <stdexcept>
#include <streambuf>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#include "detail/exceptions.hpp"
#include "problem.hpp"
#include "vector_harness.hpp"
#include <doctest.h>

// Named, not anonymous: unity builds combine test translation units.
namespace resource_subscriptions_test {

using afd::Actor;
using afd::ActorKind;
using afd::CommandContext;
using afd::CommandDefinition;
using afd::CommandRegistry;
using afd::CommandRegistryOptions;
using afd::ContextField;
using afd::Json;
using afd::PrincipalCredentials;
using afd::mcp::NotificationUriRejection;
using afd::mcp::RequestInfo;
using afd::mcp::ResourceAudiencePrincipal;
using afd::mcp::ResourceEntry;
using afd::mcp::ResourceProvider;
using afd::mcp::ResourceSubscriptionCaller;
using afd::mcp::ResourceSubscriptionConfig;
using afd::mcp::ResourceUpdateAudienceDescriptor;
using afd::mcp::Skill;
using afd::mcp::SkillCatalog;
using afd::mcp::SkillFile;
using afd::mcp::StaticResource;
using afd::mcp::StdioServer;
using afd::mcp::StdioServerOptions;

constexpr const char* legacy_ver = "2025-11-25";

const Json& spec_vectors() {
    static const Json data = afd_test::load_vectors("resource-subscriptions.json");
    return data;
}

ResourceProvider make_provider(const std::vector<std::string>& uris = {"doc://proj-a/1",
                                                                       "doc://proj-a/2"}) {
    ResourceProvider provider;
    int idx = 1;
    for (const auto& uri : uris) {
        provider.static_resources.push_back(StaticResource{
            .entry =
                ResourceEntry{
                    .uri = uri,
                    .name = "Doc " + std::to_string(idx++),
                    .mime_type = "text/plain",
                },
            .bytes = "body-" + uri,
        });
    }
    return provider;
}

SkillCatalog make_skill_catalog() {
    SkillCatalog catalog;
    catalog.skills.push_back(Skill{
        .path = "demo",
        .files = {SkillFile{
            .path = "SKILL.md",
            .bytes = "---\nname: demo\ndescription: Demo skill\n---\nBody\n",
        }},
    });
    return catalog;
}

ContextField make_scope_context_field(bool required) {
    const Json& cf = spec_vectors().at("shared").at("contextField");
    return ContextField{
        .name = cf.at("name").get<std::string>(),
        .meta = cf.at("meta").get<std::string>(),
        .schema = cf.at("schema"),
        .journal = false,
        .required = required,
    };
}

std::function<bool(std::string_view, const ResourceSubscriptionCaller&)>
make_can_subscribe(std::string_view rule) {
    if (rule.rfind("prefix:", 0) == 0) {
        std::string prefix(rule.substr(7));
        return
            [prefix = std::move(prefix)](std::string_view uri, const ResourceSubscriptionCaller&) {
                return uri.rfind(prefix, 0) == 0;
            };
    }
    if (rule == "matches-scope-projectId") {
        return [](std::string_view uri, const ResourceSubscriptionCaller& caller) {
            if (!caller.context_fields.is_object()) {
                return false;
            }
            const auto scope_it = caller.context_fields.find("scope");
            if (scope_it == caller.context_fields.end() || !scope_it->is_object()) {
                return false;
            }
            const auto pid_it = scope_it->find("projectId");
            if (pid_it == scope_it->end() || !pid_it->is_string()) {
                return false;
            }
            const std::string& pid = pid_it->get_ref<const std::string&>();
            return !pid.empty() && uri.rfind("doc://" + pid + "/", 0) == 0;
        };
    }
    FAIL("Unknown canSubscribeRule: " << rule);
    return {};
}

Json send_rpc(StdioServer& server, std::string_view method, Json params, bool modern,
              const Json& id = 1) {
    if (modern) {
        if (!params.is_object()) {
            params = Json::object();
        }
        Json meta = params.contains("_meta") && params["_meta"].is_object() ? params["_meta"]
                                                                            : Json::object();
        meta.update(afd_test::modern_meta());
        params["_meta"] = std::move(meta);
    }
    const Json req{{"jsonrpc", "2.0"}, {"id", id}, {"method", method}, {"params", params}};
    return afd_test::send_rpc(server, req);
}

void init_legacy(StdioServer& server) {
    const Json resp = send_rpc(server, "initialize",
                               {{"protocolVersion", legacy_ver},
                                {"capabilities", Json::object()},
                                {"clientInfo", {{"name", "test"}, {"version", "0.1"}}}},
                               false, 0);
    REQUIRE(resp.contains("result"));
}

/// Thread-safe line pipe feeding `StdioServer::serve`'s `std::istream`.
class LinePipe {
public:
    LinePipe() : stream_(&buf_) {}

    void send(std::string line) { buf_.push(std::move(line)); }
    void send_json(const Json& msg) { buf_.push(afd::wire::serialize(msg)); }
    bool wait_until_drained(std::chrono::milliseconds timeout = std::chrono::milliseconds(3000)) {
        return buf_.wait_until_drained(timeout);
    }
    void close() { buf_.close(); }
    std::istream& in() { return stream_; }

private:
    class PipeBuf final : public std::streambuf {
    public:
        void push(std::string line) {
            {
                const std::lock_guard lock(mutex_);
                pending_.append(line);
                pending_.push_back('\n');
            }
            cv_.notify_one();
        }
        bool wait_until_drained(std::chrono::milliseconds timeout) {
            std::unique_lock lock(mutex_);
            return drained_cv_.wait_for(lock, timeout, [this] { return pending_.empty(); });
        }
        void close() {
            {
                const std::lock_guard lock(mutex_);
                closed_ = true;
            }
            cv_.notify_one();
        }

    protected:
        int_type underflow() override {
            if (gptr() < egptr()) {
                return traits_type::to_int_type(*gptr());
            }
            std::unique_lock lock(mutex_);
            cv_.wait(lock, [this] { return !pending_.empty() || closed_; });
            if (pending_.empty()) {
                return traits_type::eof();
            }
            current_.swap(pending_);
            pending_.clear();
            drained_cv_.notify_all();
            setg(current_.data(), current_.data(), current_.data() + current_.size());
            return traits_type::to_int_type(*gptr());
        }

    private:
        std::mutex mutex_;
        std::condition_variable cv_;
        std::condition_variable drained_cv_;
        std::string pending_;
        std::string current_;
        bool closed_ = false;
    };

    PipeBuf buf_;
    std::istream stream_;
};

/// Thread-safe output capture stream that parses newline-delimited JSON lines and optionally
/// blocks on a matching line to simulate a slow reader (RS5 backpressure).
class OutPipe {
public:
    OutPipe() : stream_(&buf_) {}

    std::ostream& out() { return stream_; }

    /// Configures the stream to block inside `write` when a line containing `needle` is flushed,
    /// until `unblock()` is called.
    void block_on_substring(std::string needle) { buf_.block_on_substring(std::move(needle)); }

    bool wait_until_blocked(std::chrono::milliseconds timeout = std::chrono::milliseconds(3000)) {
        return buf_.wait_until_blocked(timeout);
    }

    void unblock() { buf_.unblock(); }

    std::optional<Json>
    wait_next(std::chrono::milliseconds timeout = std::chrono::milliseconds(3000)) {
        return buf_.wait_next(timeout);
    }

    std::vector<Json> drain_available() { return buf_.drain_available(); }

private:
    class OutBuf final : public std::streambuf {
    public:
        void block_on_substring(std::string needle) {
            const std::lock_guard lock(mutex_);
            block_needle_ = std::move(needle);
            armed_ = true;
            blocked_ = false;
            released_ = false;
        }

        bool wait_until_blocked(std::chrono::milliseconds timeout) {
            std::unique_lock lock(mutex_);
            return cv_.wait_for(lock, timeout, [this] { return blocked_; });
        }

        void unblock() {
            {
                const std::lock_guard lock(mutex_);
                released_ = true;
            }
            cv_.notify_all();
        }

        std::optional<Json> wait_next(std::chrono::milliseconds timeout) {
            std::unique_lock lock(mutex_);
            if (!cv_.wait_for(lock, timeout, [this] { return !messages_.empty(); })) {
                return std::nullopt;
            }
            Json msg = std::move(messages_.front());
            messages_.pop_front();
            return msg;
        }

        std::vector<Json> drain_available() {
            const std::lock_guard lock(mutex_);
            std::vector<Json> out;
            while (!messages_.empty()) {
                out.push_back(std::move(messages_.front()));
                messages_.pop_front();
            }
            return out;
        }

    protected:
        int_type overflow(int_type ch) override {
            if (ch == traits_type::eof()) {
                return traits_type::not_eof(ch);
            }
            const char c = static_cast<char>(ch);
            if (c == '\n') {
                std::string line = std::move(line_buf_);
                line_buf_.clear();
                handle_line(std::move(line));
            } else {
                line_buf_.push_back(c);
            }
            return ch;
        }

        std::streamsize xsputn(const char* s, std::streamsize count) override {
            for (std::streamsize i = 0; i < count; ++i) {
                if (s[i] == '\n') {
                    std::string line = std::move(line_buf_);
                    line_buf_.clear();
                    handle_line(std::move(line));
                } else {
                    line_buf_.push_back(s[i]);
                }
            }
            return count;
        }

    private:
        void handle_line(std::string line) {
            std::unique_lock lock(mutex_);
            if (armed_ && !block_needle_.empty() && line.find(block_needle_) != std::string::npos) {
                armed_ = false;
                blocked_ = true;
                cv_.notify_all();
                cv_.wait(lock, [this] { return released_; });
                blocked_ = false;
            }
            if (auto parsed = afd::parse_bounded(line)) {
                messages_.push_back(std::move(*parsed));
                cv_.notify_all();
            }
        }

        std::mutex mutex_;
        std::condition_variable cv_;
        std::string line_buf_;
        std::deque<Json> messages_;
        std::string block_needle_;
        bool armed_ = false;
        bool blocked_ = false;
        bool released_ = false;
    };

    OutBuf buf_;
    std::ostream stream_;
};

/// RAII live `StdioServer::serve` session: destructor unblocks output, closes input, and joins
/// the server thread so a failed assertion never calls `std::terminate`.
class LiveSession {
public:
    explicit LiveSession(StdioServer& server)
        : thread_([&server, this] { server.serve(in_pipe.in(), out_pipe.out()); }) {}

    ~LiveSession() { close(); }

    LiveSession(const LiveSession&) = delete;
    LiveSession& operator=(const LiveSession&) = delete;

    Json request(std::string_view method, Json params, bool modern, const Json& id = 1) {
        if (modern) {
            if (!params.is_object()) {
                params = Json::object();
            }
            Json meta = params.contains("_meta") && params["_meta"].is_object() ? params["_meta"]
                                                                                : Json::object();
            meta.update(afd_test::modern_meta());
            params["_meta"] = std::move(meta);
        }
        in_pipe.send_json({{"jsonrpc", "2.0"}, {"id", id}, {"method", method}, {"params", params}});
        const auto reply = out_pipe.wait_next();
        REQUIRE(reply.has_value());
        return *reply;
    }

    void close() {
        out_pipe.unblock();
        in_pipe.close();
        if (thread_.joinable()) {
            thread_.join();
        }
    }

    LinePipe in_pipe;
    OutPipe out_pipe;

private:
    std::thread thread_;
};

bool wait_for_slot_count(const StdioServer& server, std::size_t expected,
                         std::chrono::milliseconds timeout = std::chrono::milliseconds(3000)) {
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (std::chrono::steady_clock::now() < deadline) {
        if (server.active_subscription_count() == expected) {
            return true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    return server.active_subscription_count() == expected;
}

TEST_CASE("RS1 defaults match spec/vectors/resource-subscriptions.json") {
    const Json& d = spec_vectors().at("defaults");
    CHECK(afd::mcp::default_max_subscriptions == d.at("maxSubscriptions").get<std::int64_t>());
    CHECK(afd::mcp::default_max_subscriptions_per_principal ==
          d.at("maxSubscriptionsPerPrincipal").get<std::int64_t>());
    CHECK(afd::mcp::default_max_uris_per_subscription ==
          d.at("maxUrisPerSubscription").get<std::int64_t>());
    CHECK(afd::mcp::default_max_stream_lifetime_ms ==
          d.at("maxStreamLifetimeMs").get<std::int64_t>());
    CHECK(afd::mcp::default_max_pending_events == d.at("maxPendingEvents").get<std::int64_t>());
}

TEST_CASE("RS1 opt-out behavior and construction-time resource_subscriptions requirements") {
    CommandRegistry registry;

    // 1. Default (no resources, no skills), skills-only, and provider without opt-in all keep
    //    subscribe off, listChanged off, omit resource-subscriptions profile, and answer -32601.
    for (int mode = 0; mode < 3; ++mode) {
        CAPTURE(mode);
        StdioServerOptions opts{.name = "opt-out", .version = "1.0.0"};
        if (mode == 1) {
            opts.skills = make_skill_catalog();
        } else if (mode == 2) {
            opts.resources = make_provider();
        }
        auto server = StdioServer::create(registry, std::move(opts));
        REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

        for (const bool modern : {true, false}) {
            CAPTURE(modern);
            const Json handshake =
                modern ? send_rpc(**server, "server/discover", Json::object(), true, 1)
                       : send_rpc(**server, "initialize",
                                  {{"protocolVersion", legacy_ver},
                                   {"capabilities", Json::object()},
                                   {"clientInfo", {{"name", "t"}, {"version", "0"}}}},
                                  false, 1);
            REQUIRE(handshake.contains("result"));
            const Json& caps = handshake["result"]["capabilities"];
            if (mode == 0) {
                CHECK_FALSE(caps.contains("resources"));
            } else {
                REQUIRE(caps.contains("resources"));
                CHECK_FALSE(caps["resources"].contains("subscribe"));
                CHECK_FALSE(caps["resources"].contains("listChanged"));
            }
            const Json& profiles =
                handshake["result"]["_meta"][std::string(afd::contract_meta_key)]["profiles"];
            CHECK_FALSE(profiles.contains("resource-subscriptions"));
        }

        // Modern subscriptions/listen and legacy resources/subscribe & unsubscribe answer -32601.
        const Json listen_err =
            send_rpc(**server, "subscriptions/listen",
                     {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}}}, true, 2);
        REQUIRE(listen_err.contains("error"));
        CHECK(listen_err["error"]["code"] == -32601);

        const Json sub_err =
            send_rpc(**server, "resources/subscribe", {{"uri", "doc://proj-a/1"}}, false, 3);
        REQUIRE(sub_err.contains("error"));
        CHECK(sub_err["error"]["code"] == -32601);

        const Json unsub_err =
            send_rpc(**server, "resources/unsubscribe", {{"uri", "doc://proj-a/1"}}, false, 4);
        REQUIRE(unsub_err.contains("error"));
        CHECK(unsub_err["error"]["code"] == -32601);
    }

    // 2. Enabling resource_subscriptions without a ResourceProvider (neither or skills-only)
    //    must fail construction naming the option / ResourceProvider.
    {
        auto no_res = StdioServer::create(
            registry, {.resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
        REQUIRE_FALSE(no_res.has_value());
        CHECK(no_res.error().find("ResourceProvider") != std::string::npos);
    }
    {
        auto skills_only = StdioServer::create(
            registry, {.skills = make_skill_catalog(),
                       .resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
        REQUIRE_FALSE(skills_only.has_value());
        CHECK(skills_only.error().find("ResourceProvider") != std::string::npos);
    }
    {
        auto disabled_cfg = StdioServer::create(
            registry, {.resources = make_provider(),
                       .resource_subscriptions = ResourceSubscriptionConfig{.enabled = false}});
        REQUIRE_FALSE(disabled_cfg.has_value());
        CHECK(disabled_cfg.error().find("enabled") != std::string::npos);
    }
}

TEST_CASE("RS1/RS2 capabilityAdvertisement vectors (stdio scope)") {
    CommandRegistry registry;
    int executed = 0;
    for (const auto& tc : spec_vectors().at("capabilityAdvertisement")) {
        const std::string transport = tc.at("setup").at("transport").get<std::string>();
        if (transport != "stdio") {
            continue; // HTTP / SSE cases skipped per RS6.
        }
        ++executed;
        const std::string id = tc.at("id").get<std::string>();
        const std::string era = tc.at("setup").at("era").get<std::string>();
        CAPTURE(id);
        CAPTURE(era);

        StdioServerOptions opts{.name = "cap-vec", .version = "1.0.0"};
        if (tc.at("setup").at("hasResourceProvider").get<bool>()) {
            opts.resources = make_provider();
        }
        if (tc.at("setup").at("hasSkillCatalog").get<bool>()) {
            opts.skills = make_skill_catalog();
        }
        if (tc.at("setup").at("subscriptionsEnabled").get<bool>()) {
            opts.resource_subscriptions = ResourceSubscriptionConfig{.enabled = true};
        }

        auto server = StdioServer::create(registry, std::move(opts));
        REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

        const Json resp = era == "2026-07-28"
                              ? send_rpc(**server, "server/discover", Json::object(), true, 1)
                              : send_rpc(**server, "initialize",
                                         {{"protocolVersion", era},
                                          {"capabilities", Json::object()},
                                          {"clientInfo", {{"name", "vec"}, {"version", "0"}}}},
                                         false, 1);
        REQUIRE(resp.contains("result"));

        const Json& caps = resp["result"]["capabilities"];
        const Json& exp = tc.at("expect");
        if (exp.contains("resourcesCapabilityDeclared")) {
            CHECK(caps.contains("resources") == exp.at("resourcesCapabilityDeclared").get<bool>());
        }
        const bool subscribe = caps.contains("resources") &&
                               caps["resources"].contains("subscribe") &&
                               caps["resources"]["subscribe"].get<bool>();
        const bool list_changed = caps.contains("resources") &&
                                  caps["resources"].contains("listChanged") &&
                                  caps["resources"]["listChanged"].get<bool>();
        CHECK(subscribe == exp.at("subscribe").get<bool>());
        CHECK(list_changed == exp.at("listChanged").get<bool>());

        const Json& profiles =
            resp["result"]["_meta"][std::string(afd::contract_meta_key)]["profiles"];
        if (exp.at("advertisesProfile").get<bool>()) {
            REQUIRE(profiles.contains("resource-subscriptions"));
            CHECK(profiles["resource-subscriptions"] ==
                  Json{{"version", exp.at("profileVersion").get<std::string>()}});
        } else {
            CHECK_FALSE(profiles.contains("resource-subscriptions"));
        }
    }
    CHECK(executed == 2);
}

TEST_CASE("RS1/RS5 configValidation vectors and typed StdioServerOptions checks") {
    CommandRegistry registry;
    for (const auto& tc : spec_vectors().at("configValidation")) {
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);
        const auto parsed = afd::mcp::parse_resource_subscription_config(tc.at("config"));
        const bool expect_ok = tc.at("expect").at("accepted").get<bool>();
        if (expect_ok) {
            REQUIRE_MESSAGE(parsed.has_value(), afd_test::problem(parsed));
            auto server = StdioServer::create(
                registry, {.resources = make_provider(), .resource_subscriptions = *parsed});
            CHECK_MESSAGE(server.has_value(), afd_test::problem(server));
        } else {
            REQUIRE_FALSE(parsed.has_value());
            if (tc.at("expect").contains("field")) {
                const std::string field = tc.at("expect").at("field").get<std::string>();
                CHECK(parsed.error().find(field) != std::string::npos);
            }
        }
    }

    // Direct typed C++ config checks at StdioServer::create.
    const auto check_bad_cfg = [&](ResourceSubscriptionConfig cfg,
                                   std::string_view expected_field) {
        auto server = StdioServer::create(
            registry, {.resources = make_provider(), .resource_subscriptions = std::move(cfg)});
        REQUIRE_FALSE(server.has_value());
        CHECK(server.error().find(expected_field) != std::string::npos);
    };
    check_bad_cfg({.enabled = true, .max_subscriptions = 0}, "maxSubscriptions");
    check_bad_cfg({.enabled = true, .max_subscriptions_per_principal = 0},
                  "maxSubscriptionsPerPrincipal");
    check_bad_cfg({.enabled = true, .max_uris_per_subscription = -2}, "maxUrisPerSubscription");
    check_bad_cfg({.enabled = true, .max_stream_lifetime_ms = 0}, "maxStreamLifetimeMs");
    check_bad_cfg({.enabled = true, .max_pending_events = -1}, "maxPendingEvents");

    // Unsigned values above INT64_MAX must fail config validation rather than wrapping negative.
    const auto huge_cfg = afd::mcp::parse_resource_subscription_config(
        Json{{"enabled", true}, {"maxSubscriptions", 18446744073709551615ULL}});
    REQUIRE_FALSE(huge_cfg.has_value());
    CHECK(huge_cfg.error().find("maxSubscriptions") != std::string::npos);
}

TEST_CASE("RS4 notifyUriValidation vectors") {
    CommandRegistry registry;
    auto server = StdioServer::create(
        registry, {.resources = make_provider(),
                   .resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    for (const auto& tc : spec_vectors().at("notifyUriValidation")) {
        const std::string id = tc.at("id").get<std::string>();
        const std::string uri = tc.at("uri").get<std::string>();
        const bool expect_ok = tc.at("expect").at("accepted").get<bool>();
        CAPTURE(id);

        const auto uri_check = afd::mcp::validate_notification_uri(uri);
        CHECK(uri_check.ok == expect_ok);

        const auto notify_err = (*server)->notify_resource_updated(uri);
        if (expect_ok) {
            CHECK_FALSE(notify_err.has_value());
        } else {
            REQUIRE(uri_check.reason.has_value());
            const std::string reason = tc.at("expect").at("reason").get<std::string>();
            if (reason == "skill-uri-forbidden") {
                CHECK(*uri_check.reason == NotificationUriRejection::skill_uri_forbidden);
            } else {
                CHECK(*uri_check.reason == NotificationUriRejection::invalid_uri);
            }
            CHECK(notify_err.has_value());
        }
    }
}

TEST_CASE("RS2/RS3/RS5 listenRequests vectors (any + stdio)") {
    const Json& section = spec_vectors().at("listenRequests");
    const Json& setup = section.at("setup");
    const Json& defaults = setup.at("caseDefaults");

    std::vector<std::string> listed_uris;
    for (const auto& u : setup.at("listedUris")) {
        listed_uris.push_back(u.get<std::string>());
    }

    int executed = 0;
    for (const auto& tc : section.at("cases")) {
        const std::string transport = tc.at("transport").get<std::string>();
        if (transport == "http") {
            continue; // HTTP-only cases skipped per RS6.
        }
        ++executed;
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);

        const bool has_can_subscribe = tc.contains("hasCanSubscribe")
                                           ? tc.at("hasCanSubscribe").get<bool>()
                                           : defaults.at("hasCanSubscribe").get<bool>();
        const bool cf_required = tc.contains("contextFieldRequired")
                                     ? tc.at("contextFieldRequired").get<bool>()
                                     : defaults.at("contextFieldRequired").get<bool>();
        const int pre_open = tc.contains("preExistingOpenSubscriptions")
                                 ? tc.at("preExistingOpenSubscriptions").get<int>()
                                 : defaults.at("preExistingOpenSubscriptions").get<int>();

        auto reg = CommandRegistry::create(
            CommandRegistryOptions{.context_fields = {make_scope_context_field(cf_required)}});
        REQUIRE_MESSAGE(reg.has_value(), afd_test::problem(reg));

        ResourceSubscriptionConfig sub_cfg;
        sub_cfg.enabled = true;
        sub_cfg.max_subscriptions = setup.at("maxSubscriptions").get<std::int64_t>();
        sub_cfg.max_subscriptions_per_principal =
            setup.at("maxSubscriptionsPerPrincipal").get<std::int64_t>();
        sub_cfg.max_uris_per_subscription = setup.at("maxUrisPerSubscription").get<std::int64_t>();
        if (has_can_subscribe) {
            sub_cfg.can_subscribe =
                make_can_subscribe(tc.at("canSubscribeRule").get<std::string>());
        }

        auto server = StdioServer::create(**reg, {.name = "listen-vec",
                                                  .version = "1.0.0",
                                                  .resources = make_provider(listed_uris),
                                                  .resource_subscriptions = std::move(sub_cfg)});
        REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

        LiveSession session(**server);
        for (int i = 0; i < pre_open; ++i) {
            const Json pre_params{
                {"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                {"_meta", {{"dev.loam/scope", {{"projectId", "proj-a"}}}}},
            };
            const Json pre_reply = session.request("subscriptions/listen", pre_params, true,
                                                   "pre-" + std::to_string(i));
            REQUIRE(pre_reply.contains("method"));
            CHECK(pre_reply["method"] == "notifications/subscriptions/acknowledged");
        }
        REQUIRE((*server)->active_subscription_count() == static_cast<std::size_t>(pre_open));

        const Json reply =
            session.request("subscriptions/listen", tc.at("params"), true, "listen-case");
        const Json& exp = tc.at("expect");
        if (exp.at("accepted").get<bool>()) {
            REQUIRE(exp.at("streamOpened").get<bool>());
            REQUIRE(reply.contains("method"));
            CHECK(reply["method"] == "notifications/subscriptions/acknowledged");
            CHECK(reply["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] ==
                  "listen-case");
            CHECK(reply["params"]["notifications"]["resourceSubscriptions"] ==
                  exp.at("acknowledgedUris"));
            CHECK((*server)->active_subscription_count() == static_cast<std::size_t>(pre_open + 1));
        } else {
            REQUIRE_FALSE(exp.at("streamOpened").get<bool>());
            REQUIRE(reply.contains("error"));
            CHECK(reply["error"]["code"] == exp.at("errorCode").get<int>());
            CHECK((*server)->active_subscription_count() == static_cast<std::size_t>(pre_open));
        }
        session.close();
        CHECK((*server)->active_subscription_count() == 0U);
    }
    CHECK(executed == 16);
}

TEST_CASE("RS2/RS3 legacyStdioSubscribe vectors (stdio scope)") {
    int executed = 0;
    for (const auto& tc : spec_vectors().at("legacyStdioSubscribe")) {
        if (tc.at("transport").get<std::string>() != "stdio") {
            continue; // HTTP-only case skipped per RS6.
        }
        ++executed;
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);

        auto reg = CommandRegistry::create(
            CommandRegistryOptions{.context_fields = {make_scope_context_field(false)}});
        REQUIRE_MESSAGE(reg.has_value(), afd_test::problem(reg));

        StdioServerOptions opts{
            .name = "legacy-vec",
            .version = "1.0.0",
            .resources = make_provider(),
        };
        if (tc.at("subscriptionsEnabled").get<bool>()) {
            ResourceSubscriptionConfig sub_cfg;
            sub_cfg.enabled = true;
            if (tc.contains("hasCanSubscribe") && tc.at("hasCanSubscribe").get<bool>()) {
                sub_cfg.can_subscribe =
                    make_can_subscribe(tc.at("canSubscribeRule").get<std::string>());
            }
            opts.resource_subscriptions = std::move(sub_cfg);
        }

        auto server = StdioServer::create(**reg, std::move(opts));
        REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));
        LiveSession session(**server);
        REQUIRE(session
                    .request("initialize",
                             {{"protocolVersion", legacy_ver},
                              {"capabilities", Json::object()},
                              {"clientInfo", {{"name", "test"}, {"version", "0.1"}}}},
                             false, 0)
                    .contains("result"));

        const Json reply =
            session.request(tc.at("method").get<std::string>(), tc.at("params"), false, 2);
        const Json& exp = tc.at("expect");
        if (exp.at("accepted").get<bool>()) {
            REQUIRE(reply.contains("result"));
            CHECK(reply["result"] == exp.at("result"));
        } else {
            REQUIRE(reply.contains("error"));
            CHECK(reply["error"]["code"] == exp.at("errorCode").get<int>());
            if (exp.contains("errorDataUri")) {
                REQUIRE(reply["error"].contains("data"));
                CHECK(reply["error"]["data"]["uri"] == exp.at("errorDataUri"));
            }
        }
        session.close();
        CHECK((*server)->active_subscription_count() == 0U);
    }
    CHECK(executed == 8);
}

TEST_CASE("RS4 audienceDescriptors validation and matching vectors") {
    const Json& section = spec_vectors().at("audienceDescriptors");

    CommandRegistry registry;
    auto server = StdioServer::create(
        registry, {.resources = make_provider(),
                   .resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    for (const auto& tc : section.at("validation")) {
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);
        const auto parsed = afd::mcp::parse_audience_descriptor(tc.at("descriptor"));
        const bool expect_ok = tc.at("expect").at("accepted").get<bool>();
        CHECK(parsed.has_value() == expect_ok);
        if (expect_ok) {
            REQUIRE(parsed.has_value());
            CHECK_FALSE(afd::mcp::validate_audience_descriptor(*parsed).has_value());
            CHECK_FALSE((*server)
                            ->notify_resource_updated("doc://proj-a/1", {.audience = *parsed})
                            .has_value());
        }
    }

    // Typed invalid descriptors fail synchronously in both validate_audience_descriptor and
    // notify_resource_updated.
    {
        const ResourceUpdateAudienceDescriptor empty{};
        CHECK(afd::mcp::validate_audience_descriptor(empty).has_value());
        CHECK(
            (*server)->notify_resource_updated("doc://proj-a/1", {.audience = empty}).has_value());

        const ResourceUpdateAudienceDescriptor issuer_only{
            .principals = std::vector<ResourceAudiencePrincipal>{{.issuer = "https://idp.example"}},
        };
        CHECK(afd::mcp::validate_audience_descriptor(issuer_only).has_value());
        CHECK((*server)
                  ->notify_resource_updated("doc://proj-a/1", {.audience = issuer_only})
                  .has_value());

        const ResourceUpdateAudienceDescriptor bad_scope{
            .scopes = std::vector<std::string>{"bad scope"},
        };
        CHECK(afd::mcp::validate_audience_descriptor(bad_scope).has_value());
        CHECK((*server)
                  ->notify_resource_updated("doc://proj-a/1", {.audience = bad_scope})
                  .has_value());

        afd::mcp::ResourceAudiencePredicate empty_pred;
        CHECK((*server)
                  ->notify_resource_updated("doc://proj-a/1", {.audience = empty_pred})
                  .has_value());
    }

    for (const auto& tc : section.at("matching")) {
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);
        const auto desc = afd::mcp::parse_audience_descriptor(tc.at("descriptor"));
        REQUIRE_MESSAGE(desc.has_value(), afd_test::problem(desc));

        std::optional<PrincipalCredentials> creds;
        if (!tc.at("credentials").is_null()) {
            const Json& c = tc.at("credentials");
            PrincipalCredentials pc;
            pc.issuer = c.at("issuer").get<std::string>();
            pc.subject = c.at("subject").get<std::string>();
            pc.client_id = c.at("clientId").get<std::string>();
            for (const auto& s : c.at("scopes")) {
                pc.scopes.push_back(s.get<std::string>());
            }
            creds = std::move(pc);
        }
        CHECK(afd::mcp::matches_audience_descriptor(*desc, creds) ==
              tc.at("expect").at("deliver").get<bool>());
    }
}

TEST_CASE("Live modern 2026-07-28 stdio: verbatim IDs, updates, cancel, graceful complete, EOF") {
    CommandRegistry registry;
    REQUIRE_FALSE(registry
                      .register_command({.name = "sub-echo",
                                         .description = "Echo",
                                         .handler =
                                             [](const Json&, CommandContext&) {
                                                 return afd::success(Json{{"ok", true}});
                                             },
                                         .expose = {.mcp = true}})
                      .has_value());

    auto server =
        StdioServer::create(registry, {.name = "live-modern",
                                       .version = "2.3.4",
                                       .resources = make_provider(),
                                       .resource_subscriptions = ResourceSubscriptionConfig{
                                           .enabled = true, .max_subscriptions = 2}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    auto& in_pipe = session.in_pipe;
    auto& out_pipe = session.out_pipe;

    // 1. Open integer-ID subscription (id = 7) and string-ID subscription (id = "sub-alpha").
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 7},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto ack1 = out_pipe.wait_next();
    REQUIRE(ack1.has_value());
    CHECK((*ack1)["method"] == "notifications/subscriptions/acknowledged");
    CHECK((*ack1)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] == 7);
    CHECK((*ack1)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)]
              .is_number_integer());
    CHECK((*ack1)["params"]["notifications"]["resourceSubscriptions"] ==
          Json::array({"doc://proj-a/1"}));

    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", "sub-alpha"},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/2"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto ack2 = out_pipe.wait_next();
    REQUIRE(ack2.has_value());
    CHECK((*ack2)["method"] == "notifications/subscriptions/acknowledged");
    CHECK((*ack2)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] ==
          "sub-alpha");
    CHECK((*ack2)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)].is_string());
    CHECK((*server)->active_subscription_count() == 2U);

    // 2. Duplicate active request id is rejected with -32602; capacity full rejects new id -32603.
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 7},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto dup_err = out_pipe.wait_next();
    REQUIRE(dup_err.has_value());
    CHECK((*dup_err)["error"]["code"] == -32602);

    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", "7"},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto cap_err = out_pipe.wait_next();
    REQUIRE(cap_err.has_value());
    // "7" is distinct from integer 7, so it reaches capacity check (-32603).
    CHECK((*cap_err)["error"]["code"] == -32603);

    // 3. Interleaved tools/call works while subscriptions are open.
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 99},
                       {"method", "tools/call"},
                       {"params",
                        {{"name", "sub-echo"},
                         {"arguments", Json::object()},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto call_resp = out_pipe.wait_next();
    REQUIRE(call_resp.has_value());
    CHECK((*call_resp)["id"] == 99);
    CHECK((*call_resp)["result"]["structuredContent"]["success"] == true);

    // 4. notify_resource_updated delivers URI-only payload with verbatim subscriptionId.
    CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
    const auto upd1 = out_pipe.wait_next();
    REQUIRE(upd1.has_value());
    CHECK((*upd1)["method"] == "notifications/resources/updated");
    CHECK((*upd1)["params"] ==
          Json{{"uri", "doc://proj-a/1"},
               {"_meta", {{std::string(afd::mcp::subscription_id_meta_key), 7}}}});

    // 5. notifications/cancelled cancels id=7 and frees its slot immediately.
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"method", "notifications/cancelled"},
                       {"params", {{"requestId", 7}}}});
    REQUIRE(wait_for_slot_count(**server, 1U));

    // Publishing to doc://proj-a/1 is now a no-op; slot 2 is available again for string "7".
    CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", "7"},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto ack3 = out_pipe.wait_next();
    REQUIRE(ack3.has_value());
    CHECK((*ack3)["method"] == "notifications/subscriptions/acknowledged");
    CHECK((*ack3)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] == "7");
    CHECK((*server)->active_subscription_count() == 2U);

    // 6. Orderly shutdown (`close_subscriptions`) emits graceful SubscriptionsListenResult for
    //    both active modern streams and releases slots immediately.
    (*server)->close_subscriptions();
    CHECK((*server)->active_subscription_count() == 0U);
    const auto done1 = out_pipe.wait_next();
    const auto done2 = out_pipe.wait_next();
    REQUIRE(done1.has_value());
    REQUIRE(done2.has_value());

    std::vector<Json> completed{*done1, *done2};
    bool saw_alpha = false;
    bool saw_seven = false;
    for (const auto& msg : completed) {
        REQUIRE(msg.contains("result"));
        CHECK(msg["result"]["resultType"] == "complete");
        CHECK(msg["result"]["_meta"]["io.modelcontextprotocol/serverInfo"] ==
              Json{{"name", "live-modern"}, {"version", "2.3.4"}});
        CHECK(msg["result"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] == msg["id"]);
        if (msg["id"] == "sub-alpha") {
            saw_alpha = true;
        } else if (msg["id"] == "7") {
            saw_seven = true;
        }
    }
    CHECK(saw_alpha);
    CHECK(saw_seven);

    // 7. Open one more subscription and close stdin (disconnect) -> slot released immediately.
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 100},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto ack4 = out_pipe.wait_next();
    REQUIRE(ack4.has_value());
    CHECK((*server)->active_subscription_count() == 1U);

    session.close();
    CHECK((*server)->active_subscription_count() == 0U);
}

TEST_CASE("Live legacy 2025-11-25 stdio: updates, idempotent re-subscribe, limits, disconnect") {
    CommandRegistry registry;
    auto server =
        StdioServer::create(registry, {.name = "live-legacy",
                                       .version = "1.0.0",
                                       .resources = make_provider(),
                                       .resource_subscriptions = ResourceSubscriptionConfig{
                                           .enabled = true, .max_subscriptions = 1}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    auto& in_pipe = session.in_pipe;
    auto& out_pipe = session.out_pipe;

    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 1},
                       {"method", "initialize"},
                       {"params",
                        {{"protocolVersion", legacy_ver},
                         {"capabilities", Json::object()},
                         {"clientInfo", {{"name", "legacy"}, {"version", "0"}}}}}});
    REQUIRE(out_pipe.wait_next().has_value());

    // Subscribe to doc://proj-a/1 (consumes slot 1 of 1).
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 2},
                       {"method", "resources/subscribe"},
                       {"params", {{"uri", "doc://proj-a/1"}}}});
    const auto sub1 = out_pipe.wait_next();
    REQUIRE(sub1.has_value());
    CHECK((*sub1)["result"] == Json::object());
    CHECK((*server)->active_subscription_count() == 1U);

    // RS2 Step 3: idempotent re-subscribe succeeds BEFORE maxSubscriptions check!
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 3},
                       {"method", "resources/subscribe"},
                       {"params", {{"uri", "doc://proj-a/1"}}}});
    const auto resub = out_pipe.wait_next();
    REQUIRE(resub.has_value());
    CHECK((*resub)["result"] == Json::object());
    CHECK((*server)->active_subscription_count() == 1U);

    // Distinct second URI hits maxSubscriptions (-32603).
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 4},
                       {"method", "resources/subscribe"},
                       {"params", {{"uri", "doc://proj-a/2"}}}});
    const auto full = out_pipe.wait_next();
    REQUIRE(full.has_value());
    CHECK((*full)["error"]["code"] == -32603);

    // Legacy notification has params: { uri } only (no _meta).
    CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
    const auto upd = out_pipe.wait_next();
    REQUIRE(upd.has_value());
    CHECK((*upd)["method"] == "notifications/resources/updated");
    CHECK((*upd)["params"] == Json{{"uri", "doc://proj-a/1"}});

    // Unsubscribe releases the slot so doc://proj-a/2 can now subscribe.
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 5},
                       {"method", "resources/unsubscribe"},
                       {"params", {{"uri", "doc://proj-a/1"}}}});
    const auto unsub = out_pipe.wait_next();
    REQUIRE(unsub.has_value());
    CHECK((*unsub)["result"] == Json::object());
    CHECK((*server)->active_subscription_count() == 0U);

    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", 6},
                       {"method", "resources/subscribe"},
                       {"params", {{"uri", "doc://proj-a/2"}}}});
    const auto sub2 = out_pipe.wait_next();
    REQUIRE(sub2.has_value());
    CHECK((*sub2)["result"] == Json::object());
    CHECK((*server)->active_subscription_count() == 1U);

    // Modern-era resources/subscribe is refused (-32601); legacy subscriptions/listen is refused.
    in_pipe.send_json(
        {{"jsonrpc", "2.0"},
         {"id", 7},
         {"method", "resources/subscribe"},
         {"params", {{"uri", "doc://proj-a/2"}, {"_meta", afd_test::modern_meta()}}}});
    const auto wrong_era1 = out_pipe.wait_next();
    REQUIRE(wrong_era1.has_value());
    CHECK((*wrong_era1)["error"]["code"] == -32601);

    in_pipe.send_json(
        {{"jsonrpc", "2.0"},
         {"id", 8},
         {"method", "subscriptions/listen"},
         {"params", {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/2"}}}}}}});
    const auto wrong_era2 = out_pipe.wait_next();
    REQUIRE(wrong_era2.has_value());
    CHECK((*wrong_era2)["error"]["code"] == -32601);

    // Disconnect releases legacy subscription slot immediately.
    session.close();
    CHECK((*server)->active_subscription_count() == 0U);
}

TEST_CASE("RS3/RS4 context_hook precedence, audience isolation, and fail-closed hook errors") {
    auto reg = CommandRegistry::create(
        CommandRegistryOptions{.context_fields = {make_scope_context_field(false)}});
    REQUIRE_MESSAGE(reg.has_value(), afd_test::problem(reg));

    std::mutex err_mutex;
    std::vector<std::string> errors;

    int hook_calls = 0;
    std::string seen_can_subscribe_project;
    std::optional<Actor> seen_actor;
    bool throw_in_can_subscribe = false;

    auto server = StdioServer::create(
        **reg,
        {
            .name = "audience-test",
            .version = "1.0.0",
            .context_hook =
                [&](CommandContext& ctx, const RequestInfo& info) {
                    ++hook_calls;
                    const auto who = info.meta.find("com.example/caller");
                    if (who != info.meta.end() && who->is_string()) {
                        const std::string& tag = who->get_ref<const std::string&>();
                        if (tag == "alice") {
                            ctx.actor = Actor{.kind = ActorKind::human, .id = "alice"};
                            ctx.credentials = PrincipalCredentials{
                                .issuer = "https://idp.example",
                                .subject = "alice",
                                .client_id = "app-a",
                                .scopes = {"doc:read", "proj:a"},
                            };
                            // Trusted host context value must override forged
                            // `_meta["dev.loam/scope"]`.
                            ctx.extra["scope"] = Json{{"projectId", "proj-a"}};
                        } else if (tag == "bob") {
                            ctx.actor = Actor{.kind = ActorKind::human, .id = "bob"};
                            ctx.credentials = PrincipalCredentials{
                                .issuer = "https://idp.example",
                                .subject = "bob",
                                .client_id = "app-b",
                                .scopes = {"doc:read", "proj:b"},
                            };
                        }
                    }
                },
            .resources = make_provider({"doc://proj-a/shared"}),
            .resource_subscriptions =
                ResourceSubscriptionConfig{
                    .enabled = true,
                    .can_subscribe =
                        [&](std::string_view uri, const ResourceSubscriptionCaller& caller) {
                            if (throw_in_can_subscribe) {
#if AFD_HAS_EXCEPTIONS
                                throw std::runtime_error("secret internal db error");
#else
                                return false;
#endif
                            }
                            seen_actor = caller.actor;
                            // Undeclared `_meta["com.example/caller"]` must NOT leak into
                            // context_fields.
                            CHECK_FALSE(caller.context_fields.contains("caller"));
                            CHECK_FALSE(caller.context_fields.contains("com.example/caller"));
                            if (caller.context_fields.contains("scope")) {
                                seen_can_subscribe_project =
                                    caller.context_fields["scope"]["projectId"].get<std::string>();
                            }
                            return uri == "doc://proj-a/shared";
                        },
                },
            .on_error =
                [&](std::string_view msg) {
                    const std::lock_guard lock(err_mutex);
                    errors.emplace_back(msg);
                },
        });
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    auto& in_pipe = session.in_pipe;
    auto& out_pipe = session.out_pipe;

    // Alice subscribes with a forged `_meta["dev.loam/scope"]` = "proj-evil"; context_hook
    // overrides it with trusted "proj-a".
    Json alice_meta = afd_test::modern_meta();
    alice_meta["com.example/caller"] = "alice";
    alice_meta["dev.loam/scope"] = Json{{"projectId", "proj-evil"}};
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", "alice-sub"},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/shared"}}}},
                         {"_meta", alice_meta}}}});
    const auto ack_alice = out_pipe.wait_next();
    REQUIRE(ack_alice.has_value());
    CHECK((*ack_alice)["method"] == "notifications/subscriptions/acknowledged");
    CHECK(seen_can_subscribe_project == "proj-a");
    REQUIRE(seen_actor.has_value());
    CHECK(seen_actor->id == std::optional<std::string>("alice"));

    // Bob subscribes to the exact same URI.
    Json bob_meta = afd_test::modern_meta();
    bob_meta["com.example/caller"] = "bob";
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", "bob-sub"},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/shared"}}}},
                         {"_meta", bob_meta}}}});
    REQUIRE(out_pipe.wait_next().has_value());

    // Anon (no credentials) subscribes to the exact same URI.
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", "anon-sub"},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/shared"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    REQUIRE(out_pipe.wait_next().has_value());
    CHECK(hook_calls == 3);

    // 1. Descriptor targeting Alice delivers ONLY to alice-sub (not bob-sub, not anon-sub).
    const ResourceUpdateAudienceDescriptor alice_only{
        .principals = std::vector<ResourceAudiencePrincipal>{{.issuer = "https://idp.example",
                                                              .subject = "alice"}},
        .scopes = std::vector<std::string>{"proj:a"},
    };
    CHECK_FALSE(
        (*server)->notify_resource_updated("doc://proj-a/shared", {.audience = alice_only}));
    const auto only_alice = out_pipe.wait_next();
    REQUIRE(only_alice.has_value());
    CHECK((*only_alice)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] ==
          "alice-sub");
    // Ensure no leaked audience/credentials keys on the wire notification.
    CHECK((*only_alice)["params"].size() == 2U);
    // Short wait confirms neither bob-sub nor anon-sub received it.
    CHECK_FALSE(out_pipe.wait_next(std::chrono::milliseconds(50)).has_value());

    // 2. Function predicate targeting Bob delivers ONLY to bob-sub; throwing on Alice fails
    //    closed for Alice, reports to on_error, and still delivers to Bob.
    const auto bob_predicate = [](const ResourceSubscriptionCaller& caller) -> bool {
        if (caller.actor && caller.actor->id == std::optional<std::string>("alice")) {
#if AFD_HAS_EXCEPTIONS
            throw std::runtime_error("predicate boom");
#else
            return false;
#endif
        }
        return caller.actor && caller.actor->id == std::optional<std::string>("bob");
    };
    CHECK_FALSE((*server)
                    ->notify_resource_updated("doc://proj-a/shared", {.audience = bob_predicate})
                    .has_value());
    const auto only_bob = out_pipe.wait_next();
    REQUIRE(only_bob.has_value());
    CHECK((*only_bob)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] ==
          "bob-sub");
    CHECK_FALSE(out_pipe.wait_next(std::chrono::milliseconds(50)).has_value());

#if AFD_HAS_EXCEPTIONS
    {
        const std::lock_guard lock(err_mutex);
        REQUIRE(errors.size() == 1U);
        CHECK(errors.back().find("predicate boom") != std::string::npos);
    }

    // 3. Throwing can_subscribe fails closed, reports to on_error, and never leaks details.
    throw_in_can_subscribe = true;
    in_pipe.send_json({{"jsonrpc", "2.0"},
                       {"id", "throw-sub"},
                       {"method", "subscriptions/listen"},
                       {"params",
                        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/shared"}}}},
                         {"_meta", afd_test::modern_meta()}}}});
    const auto refused = out_pipe.wait_next();
    REQUIRE(refused.has_value());
    CHECK((*refused)["error"]["code"] == -32602);
    CHECK((*refused)["error"]["message"].get<std::string>().find("secret internal") ==
          std::string::npos);
    {
        const std::lock_guard lock(err_mutex);
        REQUIRE(errors.size() == 2U);
        CHECK(errors.back().find("secret internal") != std::string::npos);
    }
#endif

    session.close();
    CHECK((*server)->active_subscription_count() == 0U);
}

TEST_CASE("RS5 slow-reader maxPendingEvents overflow closes stream and releases slot immediately") {
    CommandRegistry registry;

    // Modern 2026-07-28 overflow test.
    {
        auto server = StdioServer::create(
            registry, {.name = "overflow-modern",
                       .version = "1.0.0",
                       .resources = make_provider(),
                       .resource_subscriptions = ResourceSubscriptionConfig{
                           .enabled = true, .max_subscriptions = 1, .max_pending_events = 2}});
        REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

        LiveSession session(**server);
        auto& in_pipe = session.in_pipe;
        auto& out_pipe = session.out_pipe;

        in_pipe.send_json({{"jsonrpc", "2.0"},
                           {"id", "slow-1"},
                           {"method", "subscriptions/listen"},
                           {"params",
                            {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                             {"_meta", afd_test::modern_meta()}}}});
        const auto ack = out_pipe.wait_next();
        REQUIRE(ack.has_value());
        CHECK((*server)->active_subscription_count() == 1U);

        // Block output on the first update notification so the writer thread stalls in-flight.
        out_pipe.block_on_substring("notifications/resources/updated");
        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        REQUIRE(out_pipe.wait_until_blocked());

        // Queue up to max_pending_events (2) while blocked; subscription stays open.
        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        CHECK((*server)->active_subscription_count() == 1U);

        // One more exceeds max_pending_events -> drops overflow, closes slow reader without
        // SubscriptionsListenResult, and releases capacity slot immediately while still blocked!
        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        CHECK((*server)->active_subscription_count() == 0U);

        // Unblock writer and verify no SubscriptionsListenResult was sent for slow-1.
        out_pipe.unblock();
        const auto in_flight_upd = out_pipe.wait_next();
        REQUIRE(in_flight_upd.has_value());
        CHECK((*in_flight_upd)["method"] == "notifications/resources/updated");

        // Slot is reusable for a brand-new subscription.
        in_pipe.send_json({{"jsonrpc", "2.0"},
                           {"id", "fast-2"},
                           {"method", "subscriptions/listen"},
                           {"params",
                            {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/2"}}}},
                             {"_meta", afd_test::modern_meta()}}}});
        const auto ack_fast = out_pipe.wait_next();
        REQUIRE(ack_fast.has_value());
        CHECK((*ack_fast)["method"] == "notifications/subscriptions/acknowledged");
        CHECK((*ack_fast)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] ==
              "fast-2");
        CHECK((*server)->active_subscription_count() == 1U);

        session.close();
        CHECK((*server)->active_subscription_count() == 0U);

        // Confirm no graceful SubscriptionsListenResult was emitted for slow-1.
        for (const auto& leftover : out_pipe.drain_available()) {
            CHECK_FALSE((leftover.contains("id") && leftover["id"] == "slow-1"));
        }
    }

    // Legacy 2025-11-25 overflow test.
    {
        auto server = StdioServer::create(
            registry, {.name = "overflow-legacy",
                       .version = "1.0.0",
                       .resources = make_provider(),
                       .resource_subscriptions = ResourceSubscriptionConfig{
                           .enabled = true, .max_subscriptions = 2, .max_pending_events = 2}});
        REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

        LiveSession session(**server);
        auto& in_pipe = session.in_pipe;
        auto& out_pipe = session.out_pipe;

        in_pipe.send_json({{"jsonrpc", "2.0"},
                           {"id", 1},
                           {"method", "initialize"},
                           {"params",
                            {{"protocolVersion", legacy_ver},
                             {"capabilities", Json::object()},
                             {"clientInfo", {{"name", "legacy"}, {"version", "0"}}}}}});
        REQUIRE(out_pipe.wait_next().has_value());

        in_pipe.send_json({{"jsonrpc", "2.0"},
                           {"id", 2},
                           {"method", "resources/subscribe"},
                           {"params", {{"uri", "doc://proj-a/1"}}}});
        REQUIRE(out_pipe.wait_next().has_value());
        CHECK((*server)->active_subscription_count() == 1U);

        out_pipe.block_on_substring("notifications/resources/updated");
        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        REQUIRE(out_pipe.wait_until_blocked());

        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        CHECK((*server)->active_subscription_count() == 1U);

        // Overflow releases legacy slot immediately.
        CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
        CHECK((*server)->active_subscription_count() == 0U);

        out_pipe.unblock();
        session.close();
        CHECK((*server)->active_subscription_count() == 0U);
    }
}

TEST_CASE("RS2 edge case: standalone handle_message refuses subscriptions without transport") {
    CommandRegistry registry;
    auto server = StdioServer::create(
        registry, {.name = "standalone",
                   .version = "1.0.0",
                   .resources = make_provider(),
                   .resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    const Json listen_err =
        send_rpc(**server, "subscriptions/listen",
                 {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}}}, true, 1);
    REQUIRE(listen_err.contains("error"));
    CHECK(listen_err["error"]["code"] == -32603);
    CHECK((*server)->active_subscription_count() == 0U);

    init_legacy(**server);
    const Json sub_err =
        send_rpc(**server, "resources/subscribe", {{"uri", "doc://proj-a/1"}}, false, 2);
    REQUIRE(sub_err.contains("error"));
    CHECK(sub_err["error"]["code"] == -32603);
    CHECK((*server)->active_subscription_count() == 0U);
}

TEST_CASE("RS2 edge case: uint64 request ID does not collide with signed -1") {
    CommandRegistry registry;
    auto server =
        StdioServer::create(registry, {.name = "uint64-id",
                                       .version = "1.0.0",
                                       .resources = make_provider(),
                                       .resource_subscriptions = ResourceSubscriptionConfig{
                                           .enabled = true, .max_subscriptions = 2}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    const Json big_id = 18446744073709551615ULL;
    const Json ack_big = session.request(
        "subscriptions/listen",
        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}}}, true, big_id);
    REQUIRE(ack_big.contains("method"));
    CHECK(ack_big["method"] == "notifications/subscriptions/acknowledged");
    CHECK(ack_big["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] == big_id);

    const Json ack_neg = session.request(
        "subscriptions/listen",
        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/2"}}}}}, true, -1);
    REQUIRE(ack_neg.contains("method"));
    CHECK(ack_neg["method"] == "notifications/subscriptions/acknowledged");
    CHECK(ack_neg["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] == -1);
    CHECK((*server)->active_subscription_count() == 2U);

    // Cancelling -1 must leave UINT64_MAX active and delivering updates.
    session.in_pipe.send_json({{"jsonrpc", "2.0"},
                               {"method", "notifications/cancelled"},
                               {"params", {{"requestId", -1}}}});
    REQUIRE(wait_for_slot_count(**server, 1U));

    CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
    const auto upd = session.out_pipe.wait_next();
    REQUIRE(upd.has_value());
    CHECK((*upd)["params"]["_meta"][std::string(afd::mcp::subscription_id_meta_key)] == big_id);
    session.close();
}

TEST_CASE("RS2 edge case: legacy unsubscribe purges queued updates") {
    CommandRegistry registry;
    auto server = StdioServer::create(
        registry, {.name = "legacy-purge",
                   .version = "1.0.0",
                   .resources = make_provider(),
                   .resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    REQUIRE(session
                .request("initialize",
                         {{"protocolVersion", legacy_ver},
                          {"capabilities", Json::object()},
                          {"clientInfo", {{"name", "legacy"}, {"version", "0"}}}},
                         false, 1)
                .contains("result"));
    REQUIRE(session.request("resources/subscribe", {{"uri", "doc://proj-a/1"}}, false, 2)
                .contains("result"));
    REQUIRE(session.request("resources/subscribe", {{"uri", "doc://proj-a/2"}}, false, 3)
                .contains("result"));

    // Block writer on doc://proj-a/1 update, then queue doc://proj-a/2 update behind it.
    session.out_pipe.block_on_substring("doc://proj-a/1");
    CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/1").has_value());
    REQUIRE(session.out_pipe.wait_until_blocked());
    CHECK_FALSE((*server)->notify_resource_updated("doc://proj-a/2").has_value());

    // Unsubscribe doc://proj-a/2 while its update is queued in pending_updates.
    session.in_pipe.send_json({{"jsonrpc", "2.0"},
                               {"id", 4},
                               {"method", "resources/unsubscribe"},
                               {"params", {{"uri", "doc://proj-a/2"}}}});
    REQUIRE(wait_for_slot_count(**server, 1U));

    session.out_pipe.unblock();
    const auto msg1 = session.out_pipe.wait_next();
    const auto msg2 = session.out_pipe.wait_next();
    REQUIRE(msg1.has_value());
    REQUIRE(msg2.has_value());
    CHECK_FALSE(session.out_pipe.wait_next(std::chrono::milliseconds(50)).has_value());

    // Only doc://proj-a/1 update and the id=4 unsubscribe reply may appear; never
    // doc://proj-a/2.
    for (const auto& m : {*msg1, *msg2}) {
        if (m.contains("method") && m["method"] == "notifications/resources/updated") {
            CHECK(m["params"]["uri"] == "doc://proj-a/1");
        }
    }
    session.close();
}

TEST_CASE("RS4 edge case: legacy caller replacement suppresses stale update") {
    CommandRegistry registry;
    auto server = StdioServer::create(
        registry, {.name = "legacy-caller-swap",
                   .version = "1.0.0",
                   .context_hook =
                       [](CommandContext& ctx, const RequestInfo& info) {
                           const auto who = info.meta.find("com.example/caller");
                           if (who != info.meta.end() && who->is_string()) {
                               ctx.actor =
                                   Actor{.kind = ActorKind::human, .id = who->get<std::string>()};
                           }
                       },
                   .resources = make_provider(),
                   .resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    REQUIRE(session
                .request("initialize",
                         {{"protocolVersion", legacy_ver},
                          {"capabilities", Json::object()},
                          {"clientInfo", {{"name", "legacy"}, {"version", "0"}}}},
                         false, 1)
                .contains("result"));
    REQUIRE(session
                .request("resources/subscribe",
                         {{"uri", "doc://proj-a/1"}, {"_meta", {{"com.example/caller", "alice"}}}},
                         false, 2)
                .contains("result"));

    // While evaluating the predicate for Alice, replace the legacy subscription with Bob.
    const auto swap_predicate = [&](const ResourceSubscriptionCaller& caller) -> bool {
        REQUIRE(caller.actor.has_value());
        CHECK(caller.actor->id == std::optional<std::string>("alice"));
        const Json swap_reply = session.request(
            "resources/subscribe",
            {{"uri", "doc://proj-a/1"}, {"_meta", {{"com.example/caller", "bob"}}}}, false, 3);
        REQUIRE(swap_reply.contains("result"));
        return true;
    };
    CHECK_FALSE((*server)
                    ->notify_resource_updated("doc://proj-a/1", {.audience = swap_predicate})
                    .has_value());
    CHECK_FALSE(session.out_pipe.wait_next(std::chrono::milliseconds(50)).has_value());
    session.close();
}

TEST_CASE("RS2 edge case: cancellation during modern listen admission leaves zero slots") {
    CommandRegistry registry;
    std::mutex gate_mutex;
    std::condition_variable gate_cv;
    bool in_can_subscribe = false;
    bool release_can_subscribe = false;

    auto server = StdioServer::create(
        registry, {.name = "cancel-during-admit",
                   .version = "1.0.0",
                   .resources = make_provider(),
                   .resource_subscriptions = ResourceSubscriptionConfig{
                       .enabled = true,
                       .can_subscribe =
                           [&](std::string_view, const ResourceSubscriptionCaller&) {
                               std::unique_lock lock(gate_mutex);
                               in_can_subscribe = true;
                               gate_cv.notify_all();
                               gate_cv.wait(lock, [&] { return release_can_subscribe; });
                               return true;
                           },
                   }});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    session.in_pipe.send_json({{"jsonrpc", "2.0"},
                               {"id", "race-1"},
                               {"method", "subscriptions/listen"},
                               {"params",
                                {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}},
                                 {"_meta", afd_test::modern_meta()}}}});
    {
        std::unique_lock lock(gate_mutex);
        REQUIRE(gate_cv.wait_for(lock, std::chrono::seconds(3), [&] { return in_can_subscribe; }));
    }

    // Send notifications/cancelled while admission is paused inside can_subscribe.
    session.in_pipe.send_json({{"jsonrpc", "2.0"},
                               {"method", "notifications/cancelled"},
                               {"params", {{"requestId", "race-1"}}}});
    REQUIRE(session.in_pipe.wait_until_drained());
    std::this_thread::sleep_for(std::chrono::milliseconds(50));

    {
        const std::lock_guard lock(gate_mutex);
        release_can_subscribe = true;
    }
    gate_cv.notify_all();

    // Send a discover request to ensure the main loop moved past race-1.
    const Json disc = session.request("server/discover", Json::object(), true, 2);
    CHECK(disc["id"] == 2);
    CHECK((*server)->active_subscription_count() == 0U);
    session.close();
}

TEST_CASE("RS2 edge case: EOF releases active subscriptions during busy handler") {
    CommandRegistry registry;
    std::mutex handler_mutex;
    std::condition_variable handler_cv;
    bool in_handler = false;
    bool release_handler = false;

    REQUIRE_FALSE(registry
                      .register_command({.name = "slow-op",
                                         .description = "Blocks until released",
                                         .handler =
                                             [&](const Json&, CommandContext&) {
                                                 std::unique_lock lock(handler_mutex);
                                                 in_handler = true;
                                                 handler_cv.notify_all();
                                                 handler_cv.wait(lock,
                                                                 [&] { return release_handler; });
                                                 return afd::success(Json{{"done", true}});
                                             },
                                         .expose = {.mcp = true}})
                      .has_value());

    auto server = StdioServer::create(
        registry, {.name = "eof-busy",
                   .version = "1.0.0",
                   .resources = make_provider(),
                   .resource_subscriptions = ResourceSubscriptionConfig{.enabled = true}});
    REQUIRE_MESSAGE(server.has_value(), afd_test::problem(server));

    LiveSession session(**server);
    const Json ack = session.request(
        "subscriptions/listen",
        {{"notifications", {{"resourceSubscriptions", {"doc://proj-a/1"}}}}}, true, 1);
    REQUIRE(ack["method"] == "notifications/subscriptions/acknowledged");
    CHECK((*server)->active_subscription_count() == 1U);

    // Start a blocking tools/call on the main dispatch loop.
    session.in_pipe.send_json({{"jsonrpc", "2.0"},
                               {"id", 2},
                               {"method", "tools/call"},
                               {"params",
                                {{"name", "slow-op"},
                                 {"arguments", Json::object()},
                                 {"_meta", afd_test::modern_meta()}}}});
    {
        std::unique_lock lock(handler_mutex);
        REQUIRE(handler_cv.wait_for(lock, std::chrono::seconds(3), [&] { return in_handler; }));
    }

    // Close stdin (EOF) while slow-op is still blocked: slot MUST release immediately!
    session.in_pipe.close();
    CHECK(wait_for_slot_count(**server, 0U));

    {
        const std::lock_guard lock(handler_mutex);
        release_handler = true;
    }
    handler_cv.notify_all();
    session.close();
}

} // namespace resource_subscriptions_test
