// The shared vector-test helpers in vector_harness.hpp: what each one accepts, and that the
// checks meant to catch a drifted vector file do fail.
#include "afd/afd.hpp"

#include <algorithm>
#include <string>
#include <string_view>
#include <vector>

#include "vector_harness.hpp"
#include <doctest.h>

using afd::Json;

TEST_CASE("vector harness: member reads a path and gives null for anything missing") {
    const Json value{{"error", {{"code", "NOT_FOUND"}}}, {"list", {1, 2}}};
    CHECK(afd_test::member(value, {"error", "code"}) == "NOT_FOUND");
    CHECK(afd_test::member(value, {"error", "retryable"}).is_null());
    CHECK(afd_test::member(value, {"list", "x"}).is_null());
    CHECK(afd_test::member(Json(nullptr), {"a"}).is_null());
}

TEST_CASE("vector harness: json_subset matches objects by member and everything else exactly") {
    const Json actual{{"id", 1}, {"todo", {{"title", "a"}, {"done", false}}}, {"tags", {"x", "y"}}};
    CHECK(afd_test::json_subset(actual, Json::object()));
    CHECK(afd_test::json_subset(actual, {{"todo", {{"title", "a"}}}}));
    CHECK_FALSE(afd_test::json_subset(actual, {{"todo", {{"title", "b"}}}}));
    CHECK_FALSE(afd_test::json_subset(actual, {{"missing", nullptr}}));
    CHECK(afd_test::json_subset(actual, {{"tags", {"x", "y"}}}));
    CHECK_FALSE(afd_test::json_subset(actual, {{"tags", {"x"}}}));
    CHECK_FALSE(afd_test::json_subset(Json(nullptr), Json::object()));
}

TEST_CASE("vector harness: expect_result compares the generic members") {
    const Json failed{{"success", false},
                      {"error", {{"code", "NOT_FOUND"}, {"message", "m"}, {"retryable", false}}}};
    afd_test::expect_result(failed,
                            {{"success", false}, {"code", "NOT_FOUND"}, {"retryable", false}});
    const Json ok{{"success", true}, {"data", {{"id", 1}, {"title", "a"}}}};
    afd_test::expect_result(ok, {{"success", true}, {"data", {{"id", 1}}}},
                            afd_test::DataMatch::subset);
    afd_test::expect_result(afd::success(Json{{"id", 1}}),
                            {{"success", true}, {"data", {{"id", 1}}}});
}

TEST_CASE("vector harness: expect_result tells an absent data from a null one" *
          doctest::should_fail()) {
    afd_test::expect_result(Json{{"success", true}}, {{"data", nullptr}});
}

TEST_CASE("vector harness: exact data does not accept a superset" * doctest::should_fail()) {
    afd_test::expect_result(Json{{"success", true}, {"data", {{"id", 1}, {"extra", 2}}}},
                            {{"data", {{"id", 1}}}});
}

TEST_CASE("vector harness: the gap check reads this language's entry") {
    const Json open{{"gaps", Json::object()}};
    afd_test::expect_no_gap(open);
    CHECK_FALSE(afd_test::documented_gap(open).has_value());
    const Json listed{{"gaps", {{"cpp", "not applicable"}}}};
    CHECK(afd_test::documented_gap(listed) == "not applicable");
}

TEST_CASE("vector harness: the gap check fails without a gaps object" * doctest::should_fail()) {
    afd_test::expect_no_gap(Json{{"cases", Json::array()}});
}

TEST_CASE("vector harness: the gap check fails on a null cpp entry" * doctest::should_fail()) {
    afd_test::expect_no_gap(Json{{"gaps", {{"cpp", nullptr}}}});
}

TEST_CASE("vector harness: for_each_case runs every case it does not skip") {
    const Json cases = Json::array({{{"id", "a"}}, {{"id", "b"}}, {{"id", "c"}}});
    std::vector<std::string> ran;
    const auto count =
        afd_test::for_each_case(cases, "id", {{"b", "not in C++"}}, [&](const Json& entry) {
            ran.push_back(entry.at("id").get<std::string>());
        });
    CHECK(count == 2);
    CHECK(ran == std::vector<std::string>{"a", "c"});
    CHECK(afd_test::find_case(cases, "c").at("id") == "c");
}

TEST_CASE("vector harness: a skipped name no longer in the file fails" * doctest::should_fail()) {
    const Json cases = Json::array({{{"id", "a"}}});
    afd_test::for_each_case(cases, "id", {{"gone", "renamed upstream"}}, [](const Json&) {});
}

TEST_CASE("vector harness: load_vectors reads a file under spec/vectors") {
    const Json vectors = afd_test::load_vectors("human-relay.json");
    CHECK(vectors.contains("gaps"));
}

// A failed REQUIRE does not leave the function in these builds, so each helper must return on
// its own: these fail their REQUIRE and go on without crashing the binary.
TEST_CASE("vector harness: a missing vector file fails without crashing" * doctest::should_fail()) {
    CHECK(afd_test::load_vectors("no-such-file.json").is_null());
}

#if AFD_HAS_MCP_STDIO
TEST_CASE("vector harness: a JSON-RPC error has no tool result" * doctest::should_fail()) {
    const Json error{{"jsonrpc", "2.0"}, {"id", 1}, {"error", {{"code", -32601}}}};
    CHECK(afd_test::tool_text(error).is_null());
}

TEST_CASE("vector harness: content without text has no tool result" * doctest::should_fail()) {
    const Json response{{"result", {{"content", Json::array({{{"type", "text"}}})}}}};
    CHECK(afd_test::tool_text(response).is_null());
}
#endif

TEST_CASE("vector harness: registry paths pick members, every element and keyed elements") {
    Json data{{"a", Json::array({Json{{"id", "x"}, {"b", 1}}, Json{{"id", "y"}, {"b", 2}},
                                 Json{{"id", 3}}, "text"})},
              {"c", {{"d", 4}}}};
    const auto pointers = [&](std::string_view path) {
        std::vector<std::string> out;
        for (const auto& slot : afd_test::select_vector_slots(data, path)) {
            out.push_back(slot.pointer().to_string());
        }
        return out;
    };
    CHECK(pointers("c/d") == std::vector<std::string>{"/c/d"});
    CHECK(pointers("a[*]/b") == std::vector<std::string>{"/a/0/b", "/a/1/b"});
    CHECK(pointers("a[id=y]") == std::vector<std::string>{"/a/1"});
    CHECK(pointers("a[id=3]") == std::vector<std::string>{"/a/2"});
    CHECK(pointers("missing/b").empty());
    CHECK(pointers("c[*]").empty());
    CHECK(pointers("a[id]").empty());
    CHECK(pointers("a[*").empty());

    auto slots = afd_test::select_vector_slots(data, "a[*]/b");
    const auto more = afd_test::select_vector_slots(data, "c/d");
    slots.insert(slots.end(), more.begin(), more.end());
    afd_test::remove_vector_slots(data, slots);
    CHECK(data ==
          Json{{"a", Json::array({Json{{"id", "x"}}, Json{{"id", "y"}}, Json{{"id", 3}}, "text"})},
               {"c", Json::object()}});
    afd_test::remove_vector_slots(data, afd_test::select_vector_slots(data, "a[*]"));
    CHECK(data["a"] == Json::array());
}

TEST_CASE("vector harness: load_vectors_for strips what the registry gives unclaimed profiles") {
    const Json full = afd_test::load_vectors("tool-strategies.json");
    CHECK(afd_test::load_vectors_for("tool-strategies.json", {"contexts", "confirmations"}) ==
          full);
    const Json core = afd_test::load_vectors_for("tool-strategies.json");
    // removeNames: the context tools leave each list, and nothing else does.
    const auto ttl_tools = [](const Json& file) {
        for (const auto& server : file["servers"]) {
            if (server["id"] == "ttl") {
                return server["lists"][0]["tools"];
            }
        }
        return Json(nullptr);
    };
    Json kept = Json::array();
    for (const auto& tool : ttl_tools(full)) {
        if (std::find(full["contextTools"].begin(), full["contextTools"].end(), tool) ==
            full["contextTools"].end()) {
            kept.push_back(tool);
        }
    }
    CHECK(kept.size() < ttl_tools(full).size());
    CHECK(ttl_tools(core) == kept);
}
