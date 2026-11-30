#include "afd/afd.hpp"

#include <memory>
#include <string>
#include <utility>

#include <doctest.h>

TEST_CASE("Expected value_or returns the held value or falls back to the default") {
    const afd::Expected<int> ok(42);
    CHECK(ok.value_or(7) == 42);

    const afd::Expected<int> err = afd::unexpected(std::string("bad"));
    CHECK(err.value_or(7) == 7);

    // Move-only value type works with rvalue value_or.
    afd::Expected<std::unique_ptr<int>> owned(std::make_unique<int>(99));
    auto taken = std::move(owned).value_or(std::make_unique<int>(0));
    REQUIRE(taken != nullptr);
    CHECK(*taken == 99);

    afd::Expected<std::unique_ptr<int>> missing = afd::unexpected(std::string("missing"));
    auto fallback = std::move(missing).value_or(std::make_unique<int>(13));
    REQUIRE(fallback != nullptr);
    CHECK(*fallback == 13);
}

TEST_CASE("Expected and_then chains values and short-circuits errors across value categories") {
    const auto double_positive = [](int n) -> afd::Expected<std::string> {
        if (n <= 0) {
            return afd::unexpected(std::string("non-positive"));
        }
        return std::to_string(n * 2);
    };

    const afd::Expected<int> ok(21);
    const auto chained = ok.and_then(double_positive);
    REQUIRE(chained.has_value());
    CHECK(*chained == "42");

    const afd::Expected<int> zero(0);
    const auto failed_inner = zero.and_then(double_positive);
    REQUIRE_FALSE(failed_inner.has_value());
    CHECK(failed_inner.error() == "non-positive");

    bool invoked = false;
    const afd::Expected<int> err = afd::unexpected(std::string("initial error"));
    const auto skipped = err.and_then([&](int n) -> afd::Expected<std::string> {
        invoked = true;
        return std::to_string(n);
    });
    CHECK_FALSE(invoked);
    REQUIRE_FALSE(skipped.has_value());
    CHECK(skipped.error() == "initial error");

    // Rvalue and_then moves move-only values and errors without copying.
    afd::Expected<std::unique_ptr<int>> movable(std::make_unique<int>(5));
    auto moved_out = std::move(movable).and_then(
        [](std::unique_ptr<int> ptr) -> afd::Expected<int> { return *ptr + 1; });
    REQUIRE(moved_out.has_value());
    CHECK(moved_out.value() == 6);

    afd::Expected<int> mutable_err = afd::unexpected(std::string("mutable"));
    mutable_err.error() += "!";
    CHECK(std::move(mutable_err).error() == "mutable!");
}

TEST_CASE("ABI inline namespace v0_3 matches header_version and library_version") {
    CHECK(afd::v0_3::header_version == afd::header_version);
    CHECK(afd::v0_3::library_version() == afd::library_version());
    CHECK(afd::v0_3::header_version == afd::v0_3::library_version());
}
