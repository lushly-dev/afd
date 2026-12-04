#include "afd/afd.hpp"

#ifdef AFD_HAS_MCP_STDIO
#include "afd/mcp_stdio.hpp"
#endif

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

#include "detail/exceptions.hpp"
#include "vector_harness.hpp"
#include <doctest.h>

namespace contract_advertisement_test {

std::string read_text_file(const std::filesystem::path& path) {
    std::ifstream in(path, std::ios::binary);
    REQUIRE(in.is_open());
    std::ostringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

std::string trim_copy(std::string s) {
    while (!s.empty() && (s.back() == '\n' || s.back() == '\r' || s.back() == ' ')) {
        s.pop_back();
    }
    return s;
}

afd::Json load_json_file(const std::filesystem::path& path) {
    auto parsed = afd::parse_bounded(read_text_file(path));
    REQUIRE(parsed.has_value());
    return std::move(*parsed);
}

} // namespace contract_advertisement_test

TEST_CASE("contract-advertisement registry sync (#1927)") {
    const std::string spec_version = contract_advertisement_test::trim_copy(
        contract_advertisement_test::read_text_file(AFD_SPEC_VERSION_FILE));
    CHECK(afd::contract_version == spec_version);

    const auto vectors = afd_test::load_vectors("contract-advertisement.json");
    CHECK(vectors.at("coreVersion").get<std::string>() == spec_version);

    const auto registry = contract_advertisement_test::load_json_file(AFD_SPEC_REGISTRY_FILE);
    const auto cpp_caps = contract_advertisement_test::load_json_file(AFD_SPEC_CPP_CAPS_FILE);

    std::map<std::string, std::string, std::less<>> expected;
    for (const auto& profile : registry.at("profiles")) {
        const std::string id = profile.at("id").get<std::string>();
        const std::string version = profile.at("version").get<std::string>();
        bool any_non_na = false;
        bool all_yes = true;
        for (const auto& cap : profile.at("capabilities")) {
            const std::string cap_id = cap.get<std::string>();
            const std::string status =
                cpp_caps.at("capabilities").at(cap_id).at("status").get<std::string>();
            if (status == "na") {
                continue;
            }
            any_non_na = true;
            if (status != "yes") {
                all_yes = false;
            }
        }
        if (any_non_na && all_yes) {
            expected.insert_or_assign(id, version);
        }
    }

    std::map<std::string, std::string, std::less<>> actual;
    for (const auto& entry : afd::cpp_supported_profiles) {
        actual.insert_or_assign(std::string(entry.id), std::string(entry.version));
    }
    CHECK(actual == expected);
}

TEST_CASE("contract-advertisement builder vectors (#1927)") {
    const auto vectors = afd_test::load_vectors("contract-advertisement.json");
    for (const auto& tc : vectors.at("builder")) {
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);
        std::map<std::string, std::string, std::less<>> input_profiles;
        for (const auto& [k, v] : tc.at("profiles").items()) {
            input_profiles.insert_or_assign(k, v.get<std::string>());
        }
        const afd::Json built =
            afd::build_server_contract(input_profiles, tc.at("version").get<std::string>());
        const auto expected = afd::parse_bounded(tc.at("expectJson").get<std::string>());
        REQUIRE(expected.has_value());
        CHECK(built == *expected);

        if (tc.contains("expectKeys")) {
            std::vector<std::string> actual_keys;
            for (const auto& [k, _] : built.at("profiles").items()) {
                actual_keys.push_back(k);
            }
            const auto expect_keys = tc.at("expectKeys").get<std::vector<std::string>>();
            CHECK(actual_keys == expect_keys);
        }
    }
}

TEST_CASE("contract-advertisement client parser vectors (#1927)") {
    const auto vectors = afd_test::load_vectors("contract-advertisement.json");
    for (const auto& tc : vectors.at("client")) {
        const std::string id = tc.at("id").get<std::string>();
        CAPTURE(id);
        const afd::Json& meta_json = tc.at("meta");
        const auto parsed = afd::parse_server_contract(meta_json.is_null() ? nullptr : &meta_json);
        if (tc.at("expect").is_null()) {
            CHECK(!parsed.has_value());
        } else {
            REQUIRE(parsed.has_value());
            CHECK(parsed->version == tc.at("expect").at("version").get<std::string>());
            std::map<std::string, afd::ServerContractProfile, std::less<>> exp_profiles;
            for (const auto& [k, v] : tc.at("expect").at("profiles").items()) {
                exp_profiles.insert_or_assign(
                    k, afd::ServerContractProfile{.version = v.at("version").get<std::string>()});
            }
            CHECK(parsed->profiles == exp_profiles);
        }
    }
}

#ifdef AFD_HAS_MCP_STDIO
TEST_CASE("contract-advertisement server and ignored vectors over stdio (#1927)") {
    const auto vectors = afd_test::load_vectors("contract-advertisement.json");
    const std::string spec_version = contract_advertisement_test::trim_copy(
        contract_advertisement_test::read_text_file(AFD_SPEC_VERSION_FILE));

    for (const auto& tc : vectors.at("server")) {
        if (tc.at("transport").get<std::string>() != "stdio") {
            continue;
        }
        const std::string id = tc.at("id").get<std::string>();
        const auto& features = tc.at("features");
        const auto has_feature = [&](std::string_view key) {
            const auto it = features.find(std::string(key));
            return it != features.end() && it->is_boolean() && it->get<bool>();
        };

        for (const std::string era : {"modern", "legacy"}) {
            CAPTURE(id);
            CAPTURE(era);
            afd::CommandRegistryOptions reg_opts;
            if (has_feature("approvals")) {
                auto mw = afd::create_approval_middleware(afd::ApprovalMiddlewareOptions{
                    .secrets = {std::string(32, 'a')},
                });
                REQUIRE(mw.has_value());
                // Exercise compose_middleware propagation too.
                reg_opts.middleware.push_back(afd::compose_middleware({std::move(*mw)}));
            }
            if (has_feature("idempotency")) {
                reg_opts.idempotency = afd::IdempotencyOptions{};
            }
            if (has_feature("journal")) {
                // Exercise compose_middleware propagation too.
                reg_opts.middleware.push_back(afd::compose_middleware(
                    {afd::create_journal_middleware(std::make_shared<afd::MemoryJournalSink>())}));
            }
            auto reg = afd::CommandRegistry::create(std::move(reg_opts));
            REQUIRE(reg.has_value());
            REQUIRE(!(*reg)->register_command(afd::CommandDefinition{
                .name = "item-echo",
                .description = "Echo value",
                .input_schema = {{"type", "object"},
                                 {"properties", {{"value", {{"type", "string"}}}}}},
                .handler =
                    [](const afd::Json& input, afd::CommandContext&) {
                        const std::string v = input.contains("value") && input["value"].is_string()
                                                  ? input["value"].get<std::string>()
                                                  : "ok";
                        return afd::success(afd::Json{{"value", v}});
                    },
                .expose = afd::ExposeOptions{.mcp = true},
            }));

            afd::mcp::StdioServerOptions server_opts;
            server_opts.name = "contract-vectors";
            server_opts.version = "1.0.0";
            server_opts.tool_strategy = afd::mcp::ToolStrategy::individual;
            if (has_feature("resourcesAndSkills")) {
                afd::mcp::ResourceProvider provider;
                provider.static_resources.push_back(afd::mcp::StaticResource{
                    .entry =
                        afd::mcp::ResourceEntry{
                            .uri = "ui://app/home",
                            .name = "home",
                            .mime_type = "text/html;profile=mcp-app",
                        },
                    .bytes = "<p>hi</p>",
                });
                server_opts.resources = std::move(provider);
            }

            auto server = afd::mcp::StdioServer::create(**reg, std::move(server_opts));
            REQUIRE(server.has_value());

            afd::Json req =
                era == "modern"
                    ? afd::Json{{"jsonrpc", "2.0"},
                                {"id", 1},
                                {"method", "server/discover"},
                                {"params",
                                 {{"_meta",
                                   {{"io.modelcontextprotocol/protocolVersion", "2026-07-28"},
                                    {"io.modelcontextprotocol/clientCapabilities",
                                     afd::Json::object()},
                                    {"io.modelcontextprotocol/clientInfo",
                                     {{"name", "test"}, {"version", "0"}}}}}}}}
                    : afd::Json{{"jsonrpc", "2.0"},
                                {"id", 1},
                                {"method", "initialize"},
                                {"params",
                                 {{"protocolVersion", "2025-11-25"},
                                  {"capabilities", afd::Json::object()},
                                  {"clientInfo", {{"name", "test"}, {"version", "0"}}}}}};

            const auto response = afd_test::send_rpc(**server, req);
            const auto& meta = response.at("result").at("_meta");
            REQUIRE(meta.contains(std::string(afd::contract_meta_key)));
            const auto& contract = meta.at(std::string(afd::contract_meta_key));
            CHECK(contract.at("version").get<std::string>() == spec_version);

            const auto& profiles = contract.at("profiles");
            REQUIRE(profiles.is_object());
            std::vector<std::string> keys;
            for (const auto& [k, _] : profiles.items()) {
                keys.push_back(k);
            }
            auto sorted_keys = keys;
            std::sort(sorted_keys.begin(), sorted_keys.end());
            CHECK(keys == sorted_keys);

            if (tc.contains("expectPresent")) {
                for (const auto& p : tc.at("expectPresent")) {
                    const std::string pid = p.get<std::string>();
                    const auto ver = afd::supported_profile_version(pid);
                    REQUIRE(ver.has_value());
                    CHECK(profiles.contains(pid));
                    CHECK(profiles.at(pid) == afd::Json{{"version", std::string(*ver)}});
                }
            }
            if (tc.contains("expectIfSupported")) {
                for (const auto& p : tc.at("expectIfSupported")) {
                    const std::string pid = p.get<std::string>();
                    if (const auto ver = afd::supported_profile_version(pid)) {
                        CHECK(profiles.contains(pid));
                        CHECK(profiles.at(pid) == afd::Json{{"version", std::string(*ver)}});
                    } else {
                        CHECK(!profiles.contains(pid));
                    }
                }
            }
            if (tc.contains("expectAbsent")) {
                for (const auto& p : tc.at("expectAbsent")) {
                    CHECK(!profiles.contains(p.get<std::string>()));
                }
            }
        }
    }

    // Ignored vectors: plain MCP client completes handshake, tools/list, and tools/call.
    for (const auto& tc : vectors.at("ignored")) {
        const std::string era = tc.at("era").get<std::string>();
        CAPTURE(era);
        auto reg = afd::CommandRegistry::create();
        REQUIRE(reg.has_value());
        REQUIRE(!(*reg)->register_command(afd::CommandDefinition{
            .name = "item-echo",
            .description = "Echo value",
            .input_schema = {{"type", "object"}, {"properties", {{"value", {{"type", "string"}}}}}},
            .handler =
                [](const afd::Json& input, afd::CommandContext&) {
                    return afd::success(afd::Json{{"value", input.value("value", "ok")}});
                },
            .expose = afd::ExposeOptions{.mcp = true},
        }));
        afd::mcp::StdioServerOptions opts;
        opts.name = "ignored-test";
        opts.version = "1.0.0";
        opts.tool_strategy = afd::mcp::ToolStrategy::individual;

        auto server = afd::mcp::StdioServer::create(**reg, std::move(opts));
        REQUIRE(server.has_value());

        if (era == "modern") {
            const afd::Json env_meta = {
                {"io.modelcontextprotocol/protocolVersion", "2026-07-28"},
                {"io.modelcontextprotocol/clientCapabilities", afd::Json::object()},
                {"io.modelcontextprotocol/clientInfo", {{"name", "plain"}, {"version", "0"}}},
            };
            const auto r1 = afd_test::send_rpc(**server, {{"jsonrpc", "2.0"},
                                                          {"id", 1},
                                                          {"method", "server/discover"},
                                                          {"params", {{"_meta", env_meta}}}});
            CHECK(r1.at("result").at("_meta").contains(std::string(afd::contract_meta_key)));
            const auto r2 = afd_test::send_rpc(**server, {{"jsonrpc", "2.0"},
                                                          {"id", 2},
                                                          {"method", "tools/list"},
                                                          {"params", {{"_meta", env_meta}}}});
            CHECK(r2.at("result").at("tools").is_array());
            const auto r3 = afd_test::send_rpc(**server, {{"jsonrpc", "2.0"},
                                                          {"id", 3},
                                                          {"method", "tools/call"},
                                                          {"params",
                                                           {{"name", "item-echo"},
                                                            {"arguments", {{"value", "hello"}}},
                                                            {"_meta", env_meta}}}});
            afd_test::expect_result(afd_test::tool_text(r3),
                                    {{"success", true}, {"data", {{"value", "hello"}}}},
                                    afd_test::DataMatch::subset);
        } else {
            const auto r1 = afd_test::send_rpc(
                **server, {{"jsonrpc", "2.0"},
                           {"id", 1},
                           {"method", "initialize"},
                           {"params",
                            {{"protocolVersion", "2025-11-25"},
                             {"capabilities", afd::Json::object()},
                             {"clientInfo", {{"name", "plain"}, {"version", "0"}}}}}});
            CHECK(r1.at("result").at("_meta").contains(std::string(afd::contract_meta_key)));
            (void)(*server)->handle_message(afd::wire::serialize(
                afd::Json{{"jsonrpc", "2.0"}, {"method", "notifications/initialized"}}));
            const auto r2 = afd_test::send_rpc(**server, {{"jsonrpc", "2.0"},
                                                          {"id", 2},
                                                          {"method", "tools/list"},
                                                          {"params", afd::Json::object()}});
            CHECK(r2.at("result").at("tools").is_array());
            const auto r3 = afd_test::send_rpc(
                **server,
                {{"jsonrpc", "2.0"},
                 {"id", 3},
                 {"method", "tools/call"},
                 {"params", {{"name", "item-echo"}, {"arguments", {{"value", "hello"}}}}}});
            afd_test::expect_result(afd_test::tool_text(r3),
                                    {{"success", true}, {"data", {{"value", "hello"}}}},
                                    afd_test::DataMatch::subset);
        }
    }
}

#if AFD_HAS_EXCEPTIONS
TEST_CASE("contract advertisement: throwing middleware copy ctor never terminates") {
    struct ThrowingCopyMiddleware {
        bool should_throw = false;
        ThrowingCopyMiddleware() = default;
        ThrowingCopyMiddleware(const ThrowingCopyMiddleware& other)
            : should_throw(other.should_throw) {
            if (should_throw) {
                throw std::runtime_error("copy boom");
            }
        }
        ThrowingCopyMiddleware(ThrowingCopyMiddleware&&) noexcept = default;
        afd::CommandResult operator()(std::string_view, const afd::Json&, afd::CommandContext&,
                                      const afd::Next& next) const {
            return next();
        }
    };

    auto reg = afd::CommandRegistry::create();
    REQUIRE(reg.has_value());
    ThrowingCopyMiddleware mw;
    mw.should_throw = true;
    (*reg)->use(afd::CommandMiddleware(std::move(mw)));
    CHECK_FALSE((*reg)->has_approval_middleware());
    CHECK_FALSE((*reg)->has_journal_middleware());

    auto server = afd::mcp::StdioServer::create(**reg, {.name = "throw-mw", .version = "1.0.0"});
    REQUIRE(server.has_value());
    const auto resp =
        afd_test::send_rpc(**server, {{"jsonrpc", "2.0"},
                                      {"id", 1},
                                      {"method", "initialize"},
                                      {"params",
                                       {{"protocolVersion", "2025-11-25"},
                                        {"capabilities", afd::Json::object()},
                                        {"clientInfo", {{"name", "test"}, {"version", "0"}}}}}});
    const auto& profiles =
        resp.at("result").at("_meta").at(std::string(afd::contract_meta_key)).at("profiles");
    CHECK_FALSE(profiles.contains("approvals"));
    CHECK_FALSE(profiles.contains("journal"));
}
#endif

// Each middleware kind has its own tag: an approval middleware is never taken for a journal one,
// or the reverse, alone or inside compose_middleware.
TEST_CASE("contract advertisement: approval and journal middleware are told apart") {
    const auto profiles_of = [](afd::CommandRegistry& registry) {
        auto server =
            afd::mcp::StdioServer::create(registry, {.name = "kinds", .version = "1.0.0"});
        REQUIRE(server.has_value());
        const auto resp = afd_test::send_rpc(
            **server, {{"jsonrpc", "2.0"},
                       {"id", 1},
                       {"method", "initialize"},
                       {"params",
                        {{"protocolVersion", "2025-11-25"},
                         {"capabilities", afd::Json::object()},
                         {"clientInfo", {{"name", "test"}, {"version", "0"}}}}}});
        return resp.at("result").at("_meta").at(std::string(afd::contract_meta_key)).at("profiles");
    };
    const auto approval = [] {
        auto mw = afd::create_approval_middleware(
            afd::ApprovalMiddlewareOptions{.secrets = {std::string(32, 'a')}});
        REQUIRE(mw.has_value());
        return std::move(*mw);
    };
    const auto journal = [] {
        return afd::create_journal_middleware(std::make_shared<afd::MemoryJournalSink>());
    };

    for (const bool composed : {false, true}) {
        CAPTURE(composed);
        auto approvals_only = afd::CommandRegistry::create();
        REQUIRE(approvals_only.has_value());
        (*approvals_only)->use(composed ? afd::compose_middleware({approval()}) : approval());
        CHECK((*approvals_only)->has_approval_middleware());
        CHECK_FALSE((*approvals_only)->has_journal_middleware());
        const auto approval_profiles = profiles_of(**approvals_only);
        CHECK(approval_profiles.contains("approvals"));
        CHECK_FALSE(approval_profiles.contains("journal"));

        auto journal_only = afd::CommandRegistry::create();
        REQUIRE(journal_only.has_value());
        (*journal_only)->use(composed ? afd::compose_middleware({journal()}) : journal());
        CHECK((*journal_only)->has_journal_middleware());
        CHECK_FALSE((*journal_only)->has_approval_middleware());
        const auto journal_profiles = profiles_of(**journal_only);
        // Advertised once C++ lists the profile (`single.journal-secret` is partial until #3233).
        CHECK(journal_profiles.contains("journal") ==
              afd::supported_profile_version("journal").has_value());
        CHECK_FALSE(journal_profiles.contains("approvals"));
    }

    // One composition holding both: each is found, not only the first.
    auto both = afd::CommandRegistry::create();
    REQUIRE(both.has_value());
    (*both)->use(afd::compose_middleware({approval(), journal()}));
    CHECK((*both)->has_approval_middleware());
    CHECK((*both)->has_journal_middleware());
}
#endif
