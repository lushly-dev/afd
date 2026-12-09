// What every C++ test that reads spec/vectors/ shares: loading a vector file (whole, or as an
// implementation of the core alone runs it, #4414), this language's gap check, named cases with
// skip-by-name, the generic expected-CommandResult comparison and JSON-RPC framing over
// afd::mcp::StdioServer::handle_message. Test-only, not installed.
//
// Feature-specific checks (replay markers, batch items, hook payloads) stay in their files.
// Everything here is `inline` in a named namespace, so a unity build can put any test files
// that include it in one unit. It never throws: missing members read as `null`. The tests build
// with DOCTEST_CONFIG_NO_EXCEPTIONS_BUT_WITH_ALL_ASSERTS, where a failed REQUIRE does not leave
// the function, so each helper returns on its own after one.
#pragma once

#include "afd/afd.hpp"

#include <algorithm>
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
#include <vector>

#if AFD_HAS_MCP_STDIO
#include "afd/mcp_stdio.hpp"
#endif

#include "problem.hpp"
#include <doctest.h>

namespace afd_test {

/// The `gaps` key that names this language in a vector file.
inline constexpr const char* vector_language = "cpp";

/// Why `parsed` (an afd::parse_bounded result) failed, or "" when it did not. doctest builds an
/// assertion's message even when it passes (under `-s`), so a message never reads `.error()`
/// unguarded.
template <typename Parsed>
std::string parse_problem(const Parsed& parsed) {
    return problem(parsed);
}

/// A JSON file, parsed; the test fails if it cannot be.
inline afd::Json load_json_path(const std::string& path) {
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

/// One file under spec/vectors/ (AFD_VECTORS_DIR), parsed; the test fails if it cannot be.
inline afd::Json load_vectors(std::string_view name) {
    return load_json_path(std::string(AFD_VECTORS_DIR) + "/" + std::string(name));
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

/// One slot a spec/registry.json path picks: member `key` of the object at `parent`, or element
/// `index` of the array there.
struct VectorSlot {
    afd::Json::json_pointer parent;
    bool element = false;
    std::string key;
    std::size_t index = 0;

    [[nodiscard]] afd::Json::json_pointer pointer() const {
        return element ? parent / index : parent / key;
    }
};

/// Member `key` of `item` as TypeScript's `String()` writes it, for `[key=value]` and the `parts`
/// keys; nothing when `item` has no such member.
inline std::optional<std::string> vector_member_text(const afd::Json& item, std::string_view key) {
    if (!item.is_object()) {
        return std::nullopt;
    }
    const auto it = item.find(key);
    if (it == item.end()) {
        return std::nullopt;
    }
    return it->is_string() ? it->get<std::string>() : it->dump();
}

/// The slots a spec/registry.json path picks: segments split by `/`, where `name[*]` walks every
/// element of array `name` and `name[key=value]` the elements whose `key` is `value`. Only slots
/// that exist; a malformed path picks none. This is the grammar spec/registry.md states, with
/// string or integer keys; TypeScript's `select` also reads forms no registry path uses (a numeric
/// step into an array, two `=` in a selector), which this does not.
inline std::vector<VectorSlot> select_vector_slots(const afd::Json& json, std::string_view path) {
    std::vector<std::pair<afd::Json::json_pointer, const afd::Json*>> nodes{
        {afd::Json::json_pointer(), &json}};
    std::vector<VectorSlot> picked;
    while (true) {
        const auto slash = path.find('/');
        const std::string_view segment = path.substr(0, slash);
        std::string_view name = segment;
        std::optional<std::string_view> selector;
        if (const auto open = segment.find('['); open != std::string_view::npos) {
            if (segment.back() != ']') {
                return {};
            }
            name = segment.substr(0, open);
            selector = segment.substr(open + 1, segment.size() - open - 2);
            const auto equals = selector->find('=');
            const bool keyed =
                equals != std::string_view::npos && equals > 0 && equals + 1 < selector->size();
            if ((*selector != "*" && !keyed) ||
                selector->find_first_of("[]") != std::string_view::npos) {
                return {};
            }
        }
        if (name.empty() || name.find(']') != std::string_view::npos) {
            return {};
        }
        std::vector<std::pair<afd::Json::json_pointer, const afd::Json*>> next;
        picked.clear();
        const std::string key(name);
        for (const auto& [at, node] : nodes) {
            if (!node->is_object()) {
                continue;
            }
            const auto it = node->find(key);
            if (it == node->end()) {
                continue;
            }
            if (!selector) {
                picked.push_back({.parent = at, .key = key});
                next.emplace_back(at / key, &*it);
                continue;
            }
            if (!it->is_array()) {
                continue;
            }
            const auto equals = selector->find('=');
            for (std::size_t index = 0; index < it->size(); ++index) {
                const afd::Json& item = (*it)[index];
                if (*selector != "*" && vector_member_text(item, selector->substr(0, equals)) !=
                                            std::string(selector->substr(equals + 1))) {
                    continue;
                }
                picked.push_back({.parent = at / key, .element = true, .index = index});
                next.emplace_back(at / key / index, &item);
            }
        }
        nodes = std::move(next);
        if (slash == std::string_view::npos) {
            return picked;
        }
        path.remove_prefix(slash + 1);
    }
}

/// Removes each slot. Array slots go last first, so earlier indexes stay valid.
inline void remove_vector_slots(afd::Json& json, const std::vector<VectorSlot>& slots) {
    for (auto it = slots.rbegin(); it != slots.rend(); ++it) {
        afd::Json& parent = json[it->parent];
        if (it->element) {
            parent.erase(it->index);
        } else {
            parent.erase(it->key);
        }
    }
}

/// Keeps only the elements of each array slot that `keep` accepts.
template <typename Keep>
void retain_in_vector_slots(afd::Json& json, const std::vector<VectorSlot>& slots, Keep&& keep) {
    for (const auto& slot : slots) {
        afd::Json& list = json[slot.pointer()];
        if (!list.is_array()) {
            continue;
        }
        afd::Json kept = afd::Json::array();
        for (const auto& item : list) {
            if (keep(item)) {
                kept.push_back(item);
            }
        }
        list = std::move(kept);
    }
}

/// spec/vectors/<name> as an implementation that claims only `profiles` runs it (#2904,
/// spec/registry.md, "Running the core alone"): the setup spec/registry.json's `profileSetup`
/// gives to a profile it does not claim is left out, and so are the sections and entries `parts`
/// gives to such a profile. With no profiles, this is the core alone. Mirrors TypeScript's
/// loadVectorsFor (packages/core/test-support/vectors.ts).
inline afd::Json load_vectors_for(std::string_view name,
                                  std::initializer_list<std::string_view> profiles = {}) {
    const std::string file = "spec/vectors/" + std::string(name);
    afd::Json json = load_vectors(name);
    const afd::Json registry = load_json_path(AFD_SPEC_REGISTRY_FILE);
    // Compared as strings: MSVC finds `Json == std::string_view` ambiguous (C2666).
    const auto claimed = [&](const afd::Json& owner) {
        if (!owner.is_string()) {
            return false;
        }
        const std::string owner_name = owner.get<std::string>();
        return owner_name == "core" ||
               std::any_of(profiles.begin(), profiles.end(),
                           [&](std::string_view p) { return owner_name == p; });
    };
    const auto list = [](const afd::Json& value, std::string_view key) {
        afd::Json found = member(value, {key});
        return found.is_array() ? found : afd::Json::array();
    };
    const auto text = [](const afd::Json& value, std::string_view key) {
        const afd::Json found = member(value, {key});
        return found.is_string() ? found.get<std::string>() : std::string{};
    };

    for (const auto& setup : list(registry, "profileSetup")) {
        if (member(setup, {"file"}) != afd::Json(file) || claimed(member(setup, {"profile"}))) {
            continue;
        }
        for (const auto& rule : list(setup, "removeNames")) {
            const afd::Json names = list(json, text(rule, "listedIn"));
            const auto slots = select_vector_slots(json, text(rule, "from"));
            retain_in_vector_slots(json, slots, [&](const afd::Json& item) {
                return std::find(names.begin(), names.end(), item) == names.end();
            });
        }
        for (const auto& path : list(setup, "remove")) {
            remove_vector_slots(
                json, select_vector_slots(json, path.is_string() ? path.get<std::string>() : ""));
        }
    }

    std::vector<afd::Json> records;
    for (const auto& part : list(registry, "parts")) {
        if (member(part, {"file"}) == afd::Json(file)) {
            records.push_back(part);
        }
    }
    // Deeper entries first, so an entry inside an item another rule removes is still found.
    std::vector<afd::Json> rules;
    for (const auto& part : records) {
        for (const auto& rule : list(part, "entries")) {
            rules.push_back(rule);
        }
    }
    const auto depth = [&](const afd::Json& rule) {
        const std::string path = text(rule, "path");
        return std::count(path.begin(), path.end(), '/');
    };
    std::stable_sort(rules.begin(), rules.end(),
                     [&](const afd::Json& a, const afd::Json& b) { return depth(a) > depth(b); });
    for (const auto& rule : rules) {
        const std::string key = text(rule, "key");
        std::set<std::string, std::less<>> dropped;
        const afd::Json owners = member(rule, {"owners"});
        if (owners.is_object()) {
            for (const auto& [owner, names] : owners.items()) {
                if (claimed(afd::Json(owner)) || !names.is_array()) {
                    continue;
                }
                for (const auto& entry : names) {
                    if (entry.is_string()) {
                        dropped.insert(entry.get<std::string>());
                    }
                }
            }
        }
        const auto slots = select_vector_slots(json, text(rule, "path"));
        retain_in_vector_slots(json, slots, [&](const afd::Json& item) {
            const auto value = vector_member_text(item, key);
            return !value || dropped.find(*value) == dropped.end();
        });
    }
    for (const auto& part : records) {
        const afd::Json sections = member(part, {"sections"});
        if (!sections.is_object() || !json.is_object()) {
            continue;
        }
        for (const auto& [section, owner] : sections.items()) {
            if (!claimed(owner)) {
                json.erase(section);
            }
        }
    }
    return json;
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
