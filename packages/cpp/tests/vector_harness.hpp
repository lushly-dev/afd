// What every C++ test that reads spec/vectors/ shares: loading a vector file, this language's
// gap check, named cases with skip-by-name, the generic expected-CommandResult comparison and
// JSON-RPC framing over afd::mcp::StdioServer::handle_message. Test-only, not installed.
//
// Feature-specific checks (replay markers, batch items, hook payloads) stay in their files.
// Everything here is `inline` in a named namespace, so a unity build can put any test files
// that include it in one unit. It never throws: missing members read as `null`. The tests build
// with DOCTEST_CONFIG_NO_EXCEPTIONS_BUT_WITH_ALL_ASSERTS, where a failed REQUIRE does not leave
// the function, so each helper returns on its own after one.
#pragma once

#include "afd/afd.hpp"

#include <cstddef>
#include <fstream>
#include <functional>
#include <initializer_list>
#include <iterator>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>

#if AFD_HAS_MCP_STDIO
#include "afd/mcp_stdio.hpp"
#endif

#include <doctest.h>

namespace afd_test {

/// The `gaps` key that names this language in a vector file.
inline constexpr const char* vector_language = "cpp";

/// Why `parsed` (an afd::parse_bounded result) failed, or "" when it did not. doctest builds an
/// assertion's message even when it passes (under `-s`), so a message never reads `.error()`
/// unguarded.
template <typename Parsed>
std::string parse_problem(const Parsed& parsed) {
    return parsed.has_value() ? std::string() : parsed.error().message;
}

/// One file under spec/vectors/ (AFD_VECTORS_DIR), parsed; the test fails if it cannot be.
inline afd::Json load_vectors(std::string_view name) {
    const std::string path = std::string(AFD_VECTORS_DIR) + "/" + std::string(name);
    std::ifstream in(path, std::ios::binary);
    REQUIRE_MESSAGE(in.good(), "could not open " << path);
    if (!in.good()) {
        return nullptr;
    }
    const std::string text{std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
    auto parsed = afd::parse_bounded(text);
    REQUIRE_MESSAGE(parsed.has_value(), path << ": " << parse_problem(parsed));
    if (!parsed.has_value()) {
        return nullptr;
    }
    return std::move(*parsed);
}

/// The member at `path`, or `null` when any step is missing or not an object.
inline afd::Json member(const afd::Json& value, std::initializer_list<std::string_view> path) {
    const afd::Json* at = &value;
    for (const auto name : path) {
        if (!at->is_object()) {
            return nullptr;
        }
        const auto it = at->find(name);
        if (it == at->end()) {
            return nullptr;
        }
        at = &*it;
    }
    return *at;
}

/// Why the file's `gaps` lists C++, or nothing when it does not.
inline std::optional<std::string> documented_gap(const afd::Json& vectors) {
    const afd::Json reason = member(vectors, {"gaps", vector_language});
    if (reason.is_null()) {
        return std::nullopt;
    }
    return reason.is_string() ? reason.get<std::string>() : afd::wire::serialize(reason);
}

/// Fails unless the file has a `gaps` object and it leaves C++ out (a `null` entry included).
inline void expect_no_gap(const afd::Json& vectors) {
    const afd::Json gaps = member(vectors, {"gaps"});
    REQUIRE_MESSAGE(gaps.is_object(), "gaps is not an object");
    CHECK_MESSAGE(!gaps.contains(vector_language),
                  "gaps lists cpp: " << documented_gap(vectors).value_or("null"));
}

/// The case in `cases` whose `key` member is `name`; the test fails when there is none.
inline const afd::Json& find_case(const afd::Json& cases, std::string_view name,
                                  std::string_view key = "id") {
    REQUIRE_MESSAGE(cases.is_array(), "cases is not an array");
    if (!cases.is_array()) {
        return cases;
    }
    for (const auto& entry : cases) {
        const afd::Json id = member(entry, {key});
        if (id.is_string() && id.get<std::string>() == name) {
            return entry;
        }
    }
    FAIL("no case with " << key << " \"" << name << "\"");
    return cases;
}

/// Cases this language does not run, by name, each with its reason.
using SkippedCases = std::map<std::string, std::string, std::less<>>;

/// Runs `run(entry)` for every case in `cases` except those `skipped` names (reported with
/// MESSAGE), names each one with CAPTURE, and fails if a skipped name is no longer in the file.
/// `key` is the member that names a case. Returns how many cases ran.
template <typename Run>
std::size_t for_each_case(const afd::Json& cases, std::string_view key, const SkippedCases& skipped,
                          Run&& run) {
    REQUIRE_MESSAGE(cases.is_array(), "cases is not an array");
    if (!cases.is_array()) {
        return 0;
    }
    std::set<std::string, std::less<>> seen;
    std::size_t ran = 0;
    for (const auto& entry : cases) {
        const afd::Json id = member(entry, {key});
        const std::string name = id.is_string() ? id.get<std::string>() : afd::wire::serialize(id);
        CAPTURE(name);
        if (const auto it = skipped.find(name); it != skipped.end()) {
            MESSAGE("skipped \"" << name << "\": " << it->second);
            seen.insert(name);
            continue;
        }
        run(entry);
        ++ran;
    }
    for (const auto& [name, reason] : skipped) {
        CHECK_MESSAGE(seen.count(name) == 1, "skipped case \"" << name << "\" (" << reason
                                                               << ") is no longer in the file");
    }
    return ran;
}

/// How `expect_result` compares `data`.
enum class DataMatch {
    exact,  ///< `data` equals the expected value.
    subset, ///< Every member the expected object names matches, recursively; arrays exactly.
};

/// True when `actual` holds everything `expected` names (objects recursively, all else equal).
inline bool json_subset(const afd::Json& actual, const afd::Json& expected) {
    if (!expected.is_object()) {
        return actual == expected;
    }
    if (!actual.is_object()) {
        return false;
    }
    for (const auto& [name, value] : expected.items()) {
        const auto it = actual.find(name);
        if (it == actual.end() || !json_subset(*it, value)) {
            return false;
        }
    }
    return true;
}

/// Checks the generic members of an expected CommandResult against `actual` (a serialized
/// result): `success`, `code`, `data` and `retryable`, each only when `expected` has it.
inline void expect_result(const afd::Json& actual, const afd::Json& expected,
                          DataMatch data = DataMatch::exact, std::string_view label = {}) {
    CAPTURE(label);
    if (expected.contains("success")) {
        CHECK_MESSAGE(member(actual, {"success"}) == expected.at("success"),
                      afd::wire::serialize(actual));
    }
    if (expected.contains("code")) {
        CHECK_MESSAGE(member(actual, {"error", "code"}) == expected.at("code"),
                      afd::wire::serialize(actual));
    }
    if (expected.contains("data")) {
        // An absent `data` is not a `null` one.
        CHECK_MESSAGE(actual.contains("data"), afd::wire::serialize(actual));
        const afd::Json got = member(actual, {"data"});
        if (data == DataMatch::subset) {
            CHECK_MESSAGE(json_subset(got, expected.at("data")), afd::wire::serialize(actual));
        } else {
            CHECK_MESSAGE(got == expected.at("data"), afd::wire::serialize(actual));
        }
    }
    if (expected.contains("retryable")) {
        CHECK_MESSAGE(member(actual, {"error", "retryable"}) == expected.at("retryable"),
                      afd::wire::serialize(actual));
    }
}

inline void expect_result(const afd::CommandResult& actual, const afd::Json& expected,
                          DataMatch data = DataMatch::exact, std::string_view label = {}) {
    expect_result(afd::Json(actual), expected, data, label);
}

#if AFD_HAS_MCP_STDIO

/// The MCP protocol version of a modern-era request.
inline constexpr const char* mcp_modern = "2026-07-28";

/// A modern-era request's `_meta`, with `extra` merged over it.
inline afd::Json modern_meta(const afd::Json& extra = afd::Json::object()) {
    afd::Json meta{{"io.modelcontextprotocol/protocolVersion", mcp_modern},
                   {"io.modelcontextprotocol/clientCapabilities", afd::Json::object()}};
    if (extra.is_object()) {
        meta.update(extra);
    }
    return meta;
}

/// A JSON-RPC 2.0 request.
inline afd::Json rpc_request(std::string_view method, afd::Json params, afd::Json id = 1) {
    return afd::Json{{"jsonrpc", "2.0"},
                     {"id", std::move(id)},
                     {"method", std::string(method)},
                     {"params", std::move(params)}};
}

/// Sends one serialized message and returns the parsed response; fails when there is none.
inline afd::Json send_rpc(afd::mcp::StdioServer& server, const afd::Json& message,
                          const afd::mcp::ClientRequester& ask = {}) {
    const auto out = server.handle_message(afd::wire::serialize(message), ask);
    REQUIRE_MESSAGE(out.has_value(), "no response to " << afd::wire::serialize(message));
    if (!out.has_value()) {
        return nullptr;
    }
    auto parsed = afd::parse_bounded(*out);
    REQUIRE_MESSAGE(parsed.has_value(), parse_problem(parsed));
    if (!parsed.has_value()) {
        return nullptr;
    }
    return std::move(*parsed);
}

/// The `result` member of a response; fails on a JSON-RPC error.
inline afd::Json rpc_result(const afd::Json& response) {
    const afd::Json result = member(response, {"result"});
    REQUIRE_MESSAGE(response.contains("result"), afd::wire::serialize(response));
    return result;
}

/// The CommandResult a `tools/call` response carries as text in `content[0]`.
inline afd::Json tool_text(const afd::Json& response) {
    const afd::Json result = rpc_result(response);
    const bool has_content = result.contains("content") && result.at("content").is_array() &&
                             !result.at("content").empty();
    REQUIRE_MESSAGE(has_content, afd::wire::serialize(response));
    if (!has_content) {
        return nullptr;
    }
    const afd::Json text = member(result.at("content").at(0), {"text"});
    REQUIRE(text.is_string());
    if (!text.is_string()) {
        return nullptr;
    }
    auto parsed = afd::parse_bounded(text.get<std::string>());
    REQUIRE_MESSAGE(parsed.has_value(), parse_problem(parsed));
    if (!parsed.has_value()) {
        return nullptr;
    }
    return std::move(*parsed);
}

/// The CommandResult a `tools/call` response carries: `structuredContent` when present, else
/// the text in `content[0]`.
inline afd::Json tool_result(const afd::Json& response) {
    const afd::Json result = rpc_result(response);
    if (result.contains("structuredContent")) {
        return result.at("structuredContent");
    }
    return tool_text(response);
}

#endif

} // namespace afd_test
