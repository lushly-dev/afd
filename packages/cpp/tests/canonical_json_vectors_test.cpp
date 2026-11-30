// The language-neutral vectors in spec/vectors/canonical-json.json: the approval canonical JSON
// (spec/approvals.md, "Approvals", rule 3), as afd::canonical_json writes it. The JSON inputs every
// language encodes, and the host values afd::Json can hold; the kinds it cannot are listed in the
// file's `unrepresentable.cpp` and skipped.
#include "afd/afd.hpp"

#include <cmath>
#include <fstream>
#include <iterator>
#include <limits>
#include <set>
#include <string>

#include <doctest.h>

namespace {

afd::Json load_vectors(const char* name) {
    std::ifstream in(std::string(AFD_VECTORS_DIR) + "/" + name, std::ios::binary);
    const std::string text{std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
    auto parsed = afd::parse_bounded(text);
    REQUIRE_MESSAGE(parsed.has_value(), name);
    return *parsed;
}

const std::set<std::string> unrepresentable{"bigint",      "cycle",         "date",   "instance",
                                            "keyedToJSON", "nullPrototype", "shared", "sparseArray",
                                            "toJSON",      "undefined"};

void kinds(const afd::Json& value, std::set<std::string>& found) {
    if (value.is_array()) {
        for (const auto& item : value) {
            kinds(item, found);
        }
    } else if (value.is_object()) {
        if (value.contains("$host") && value.at("$host").is_string()) {
            found.insert(value.at("$host").get<std::string>());
        }
        for (const auto& item : value) {
            kinds(item, found);
        }
    }
}

/// The value an input stands for: `integer` is its digits parsed as JSON, `nonFinite` the double.
afd::Json build(const afd::Json& value) {
    if (value.is_array()) {
        auto out = afd::Json::array();
        for (const auto& item : value) {
            out.push_back(build(item));
        }
        return out;
    }
    if (!value.is_object()) {
        return value;
    }
    if (!value.contains("$host")) {
        auto out = afd::Json::object();
        for (auto it = value.begin(); it != value.end(); ++it) {
            out[it.key()] = build(it.value());
        }
        return out;
    }
    const auto kind = value.at("$host").get<std::string>();
    if (kind == "integer") {
        auto parsed = afd::parse_bounded(value.at("decimal").get<std::string>());
        REQUIRE(parsed.has_value());
        return *parsed;
    }
    REQUIRE(kind == "nonFinite");
    const auto spelled = value.at("value").get<std::string>();
    if (spelled == "NaN") {
        return std::numeric_limits<double>::quiet_NaN();
    }
    const double infinity = std::numeric_limits<double>::infinity();
    return spelled == "-Infinity" ? -infinity : infinity;
}

} // namespace

TEST_CASE("canonical JSON vectors list the host kinds C++ cannot hold") {
    const auto vectors = load_vectors("canonical-json.json");
    std::set<std::string> listed;
    for (auto it = vectors.at("unrepresentable").at("cpp").begin();
         it != vectors.at("unrepresentable").at("cpp").end(); ++it) {
        listed.insert(it.key());
    }
    CHECK(listed == unrepresentable);
}

TEST_CASE("canonical JSON vectors encode JSON inputs as every language does") {
    const auto vectors = load_vectors("canonical-json.json");
    REQUIRE_FALSE(vectors.at("encodes").empty());
    for (const auto& entry : vectors.at("encodes")) {
        CAPTURE(entry.at("name").get<std::string>());
        const auto encoded = afd::canonical_json(entry.at("input"));
        REQUIRE(encoded.has_value());
        CHECK(*encoded == entry.at("canonical").get<std::string>());
    }
}

TEST_CASE("canonical JSON vectors encode or refuse the host values C++ can hold") {
    const auto vectors = load_vectors("canonical-json.json");
    int ran = 0;
    for (const auto& entry : vectors.at("hostValues")) {
        CAPTURE(entry.at("name").get<std::string>());
        std::set<std::string> found;
        kinds(entry.at("input"), found);
        bool skip = false;
        for (const auto& kind : found) {
            skip = skip || unrepresentable.count(kind) > 0;
        }
        if (skip) {
            continue;
        }
        const auto encoded = afd::canonical_json(build(entry.at("input")));
        if (entry.contains("refused")) {
            CHECK_FALSE(encoded.has_value());
        } else {
            REQUIRE(encoded.has_value());
            CHECK(*encoded == entry.at("canonical").get<std::string>());
        }
        ++ran;
    }
    CHECK(ran > 0);
}
