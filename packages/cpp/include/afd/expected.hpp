// A minimal stand-in for C++23 std::expected, for this C++20 library. It never throws.
#pragma once

#include <string>
#include <type_traits>
#include <utility>
#include <variant>

#if defined(AFD_ENABLE_EXCEPTIONS)
#if AFD_ENABLE_EXCEPTIONS && defined(JSON_NOEXCEPTION)
#error "afd-cpp was built with AFD_ENABLE_EXCEPTIONS=1, so JSON_NOEXCEPTION must not be defined"
#elif !AFD_ENABLE_EXCEPTIONS && !defined(JSON_NOEXCEPTION)
#error "afd-cpp was built with AFD_ENABLE_EXCEPTIONS=0, so JSON_NOEXCEPTION must be defined"
#endif
#if !AFD_ENABLE_EXCEPTIONS && (defined(__cpp_exceptions) || defined(_CPPUNWIND))
#error                                                                                             \
    "afd-cpp was built with AFD_ENABLE_EXCEPTIONS=0, but exceptions are enabled in this translation unit"
#elif AFD_ENABLE_EXCEPTIONS && !defined(__cpp_exceptions) && !defined(_CPPUNWIND)
#error                                                                                             \
    "afd-cpp was built with AFD_ENABLE_EXCEPTIONS=1, but exceptions are disabled in this translation unit"
#endif
#endif

#if defined(AFD_ENABLE_RTTI)
#if !AFD_ENABLE_RTTI && (defined(__cpp_rtti) || defined(__GXX_RTTI) || defined(_CPPRTTI))
#error "afd-cpp was built with AFD_ENABLE_RTTI=0, but RTTI is enabled in this translation unit"
#elif AFD_ENABLE_RTTI && !defined(__cpp_rtti) && !defined(__GXX_RTTI) && !defined(_CPPRTTI)
#error "afd-cpp was built with AFD_ENABLE_RTTI=1, but RTTI is disabled in this translation unit"
#endif
#endif

namespace afd {
inline namespace v0_3 {

namespace detail {

[[noreturn]] void expected_trap(const char* message) noexcept;

} // namespace detail

/// The error half of an `Expected`, as in C++23 `std::unexpected`.
template <class E>
struct Unexpected {
    E error;
};

/// Wraps `error` so it converts to a failed `Expected`.
template <class E>
Unexpected<std::decay_t<E>> unexpected(E&& error) {
    return Unexpected<std::decay_t<E>>{std::forward<E>(error)};
}

template <class T, class E = std::string>
class Expected;

namespace detail {

template <class T>
struct IsExpected : std::false_type {};

template <class T, class E>
struct IsExpected<Expected<T, E>> : std::true_type {};

template <class T>
inline constexpr bool is_expected_v = IsExpected<std::remove_cvref_t<T>>::value;

} // namespace detail

/// Either a value or an error. Accessing the wrong side prints a diagnostic and aborts
/// unconditionally in every build (Debug and Release alike), never relying on assertions or
/// exceptions, so wrong-side access traps instead of exhibiting undefined behaviour.
template <class T, class E>
class [[nodiscard]] Expected {
public:
    using value_type = T;
    using error_type = E;

    Expected(const T& value) : storage_(std::in_place_index<0>, value) {}
    Expected(T&& value) : storage_(std::in_place_index<0>, std::move(value)) {}
    template <class G>
    Expected(Unexpected<G> failure) : storage_(std::in_place_index<1>, std::move(failure.error)) {}

    [[nodiscard]] bool has_value() const noexcept { return storage_.index() == 0; }
    explicit operator bool() const noexcept { return has_value(); }

    T& value() & noexcept {
        if (auto* held = std::get_if<0>(&storage_)) {
            return *held;
        }
        detail::expected_trap("afd::Expected: value() called on an error");
    }
    const T& value() const& noexcept {
        if (auto* held = std::get_if<0>(&storage_)) {
            return *held;
        }
        detail::expected_trap("afd::Expected: value() called on an error");
    }
    T&& value() && noexcept {
        if (auto* held = std::get_if<0>(&storage_)) {
            return std::move(*held);
        }
        detail::expected_trap("afd::Expected: value() called on an error");
    }
    const T&& value() const&& noexcept {
        if (auto* held = std::get_if<0>(&storage_)) {
            return std::move(*held);
        }
        detail::expected_trap("afd::Expected: value() called on an error");
    }

    T& operator*() & noexcept { return value(); }
    const T& operator*() const& noexcept { return value(); }
    T&& operator*() && noexcept { return std::move(*this).value(); }
    const T&& operator*() const&& noexcept { return std::move(*this).value(); }
    T* operator->() noexcept { return &value(); }
    const T* operator->() const noexcept { return &value(); }

    E& error() & noexcept {
        if (auto* held = std::get_if<1>(&storage_)) {
            return *held;
        }
        detail::expected_trap("afd::Expected: error() called on a value");
    }
    const E& error() const& noexcept {
        if (auto* held = std::get_if<1>(&storage_)) {
            return *held;
        }
        detail::expected_trap("afd::Expected: error() called on a value");
    }
    E&& error() && noexcept {
        if (auto* held = std::get_if<1>(&storage_)) {
            return std::move(*held);
        }
        detail::expected_trap("afd::Expected: error() called on a value");
    }
    const E&& error() const&& noexcept {
        if (auto* held = std::get_if<1>(&storage_)) {
            return std::move(*held);
        }
        detail::expected_trap("afd::Expected: error() called on a value");
    }

    template <class U>
    [[nodiscard]] T value_or(U&& default_value) const& {
        if (auto* held = std::get_if<0>(&storage_)) {
            return *held;
        }
        return static_cast<T>(std::forward<U>(default_value));
    }
    template <class U>
    [[nodiscard]] T value_or(U&& default_value) && {
        if (auto* held = std::get_if<0>(&storage_)) {
            return std::move(*held);
        }
        return static_cast<T>(std::forward<U>(default_value));
    }

    template <class F>
    auto and_then(F&& fn) & {
        using Result = std::remove_cvref_t<decltype(std::forward<F>(fn)(value()))>;
        static_assert(detail::is_expected_v<Result>,
                      "afd::Expected::and_then callback must return an afd::Expected");
        static_assert(
            std::is_same_v<typename Result::error_type, E>,
            "afd::Expected::and_then callback must return an Expected with the same error type");
        if (auto* held = std::get_if<0>(&storage_)) {
            return std::forward<F>(fn)(*held);
        }
        return Result(unexpected(error()));
    }
    template <class F>
    auto and_then(F&& fn) const& {
        using Result = std::remove_cvref_t<decltype(std::forward<F>(fn)(value()))>;
        static_assert(detail::is_expected_v<Result>,
                      "afd::Expected::and_then callback must return an afd::Expected");
        static_assert(
            std::is_same_v<typename Result::error_type, E>,
            "afd::Expected::and_then callback must return an Expected with the same error type");
        if (auto* held = std::get_if<0>(&storage_)) {
            return std::forward<F>(fn)(*held);
        }
        return Result(unexpected(error()));
    }
    template <class F>
    auto and_then(F&& fn) && {
        using Result = std::remove_cvref_t<decltype(std::forward<F>(fn)(std::move(*this).value()))>;
        static_assert(detail::is_expected_v<Result>,
                      "afd::Expected::and_then callback must return an afd::Expected");
        static_assert(
            std::is_same_v<typename Result::error_type, E>,
            "afd::Expected::and_then callback must return an Expected with the same error type");
        if (auto* held = std::get_if<0>(&storage_)) {
            return std::forward<F>(fn)(std::move(*held));
        }
        return Result(unexpected(std::move(*this).error()));
    }
    template <class F>
    auto and_then(F&& fn) const&& {
        using Result = std::remove_cvref_t<decltype(std::forward<F>(fn)(std::move(*this).value()))>;
        static_assert(detail::is_expected_v<Result>,
                      "afd::Expected::and_then callback must return an afd::Expected");
        static_assert(
            std::is_same_v<typename Result::error_type, E>,
            "afd::Expected::and_then callback must return an Expected with the same error type");
        if (auto* held = std::get_if<0>(&storage_)) {
            return std::forward<F>(fn)(std::move(*held));
        }
        return Result(unexpected(std::move(*this).error()));
    }

private:
    std::variant<T, E> storage_;
};

} // namespace v0_3
} // namespace afd
