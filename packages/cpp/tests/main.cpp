#define DOCTEST_CONFIG_IMPLEMENT
#include "afd/expected.hpp"

#include <cstdlib>
#include <string>
#include <string_view>

#if AFD_ENABLE_EXCEPTIONS
#include <stdexcept>
#endif

#include <doctest.h>

namespace {

#if AFD_ENABLE_EXCEPTIONS
struct ThrowOnAssign {
    static inline bool armed = false;
    int value = 0;
    ThrowOnAssign() = default;
    explicit ThrowOnAssign(int v) : value(v) {}
    ThrowOnAssign(const ThrowOnAssign& other) : value(other.value) {
        if (armed) {
            throw std::runtime_error("copy failed");
        }
    }
    ThrowOnAssign(ThrowOnAssign&& other) : value(other.value) {
        if (armed) {
            throw std::runtime_error("move failed");
        }
    }
    ThrowOnAssign& operator=(const ThrowOnAssign&) = default;
    ThrowOnAssign& operator=(ThrowOnAssign&&) = default;
};

afd::Expected<ThrowOnAssign, std::string> make_valueless_expected() {
    ThrowOnAssign::armed = false;
    afd::Expected<ThrowOnAssign, std::string> target = afd::unexpected(std::string("initial"));
    afd::Expected<ThrowOnAssign, std::string> source(ThrowOnAssign{7});
    ThrowOnAssign::armed = true;
    try {
        target = std::move(source);
    } catch (...) {
    }
    ThrowOnAssign::armed = false;
    return target;
}
#endif

int run_expected_trap_probe(std::string_view mode) {
#ifdef _MSC_VER
    _set_abort_behavior(0, _WRITE_ABORT_MSG | _CALL_REPORTFAULT);
#endif
    if (mode == "value") {
        afd::Expected<int, std::string> failed = afd::unexpected(std::string("boom"));
        return failed.value();
    }
    if (mode == "value-const") {
        const afd::Expected<int, std::string> failed = afd::unexpected(std::string("boom"));
        return failed.value();
    }
    if (mode == "value-rvalue") {
        afd::Expected<int, std::string> failed = afd::unexpected(std::string("boom"));
        return std::move(failed).value();
    }
    if (mode == "deref") {
        afd::Expected<int, std::string> failed = afd::unexpected(std::string("boom"));
        return *failed;
    }
    if (mode == "error") {
        afd::Expected<int, std::string> ok(42);
        return static_cast<int>(ok.error().size());
    }
    if (mode == "error-rvalue") {
        afd::Expected<int, std::string> ok(42);
        return static_cast<int>(std::move(ok).error().size());
    }
#if AFD_ENABLE_EXCEPTIONS
    if (mode == "valueless-error") {
        auto valueless = make_valueless_expected();
        return static_cast<int>(valueless.error().size());
    }
    if (mode == "valueless-and-then") {
        auto valueless = make_valueless_expected();
        auto chained = valueless.and_then(
            [](const ThrowOnAssign& v) -> afd::Expected<int, std::string> { return v.value; });
        return chained ? chained.value() : 0;
    }
#endif
    return 0;
}

} // namespace

int main(int argc, char** argv) {
    constexpr std::string_view prefix = "--afd-trap-probe=";
    for (int i = 1; i < argc; ++i) {
        const std::string_view arg(argv[i]);
        if (arg.starts_with(prefix)) {
            return run_expected_trap_probe(arg.substr(prefix.size()));
        }
    }
    doctest::Context context;
    context.applyCommandLine(argc, argv);
    return context.run();
}
