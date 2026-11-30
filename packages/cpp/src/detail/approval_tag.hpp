// RTTI-free, exception-safe detection of AFD approval middleware inside `CommandMiddleware`
// (`std::function`), including inside `compose_middleware`.
#pragma once

#include "afd/command.hpp"

#include "detail/exceptions.hpp"

namespace afd {
inline namespace v0_3 {
namespace detail {

inline thread_local bool* approval_copy_probe = nullptr;

/// Captured by value in `create_approval_middleware` (and optionally in `compose_middleware`).
/// Copying a `CommandMiddleware` carrying this tag sets `*approval_copy_probe = true` without
/// invoking the middleware or requiring RTTI.
struct ApprovalMiddlewareTag {
    ApprovalMiddlewareTag() noexcept = default;
    ApprovalMiddlewareTag(const ApprovalMiddlewareTag&) noexcept {
        if (approval_copy_probe) {
            *approval_copy_probe = true;
        }
    }
    ApprovalMiddlewareTag(ApprovalMiddlewareTag&&) noexcept {
        if (approval_copy_probe) {
            *approval_copy_probe = true;
        }
    }
    ApprovalMiddlewareTag& operator=(const ApprovalMiddlewareTag&) noexcept = default;
    ApprovalMiddlewareTag& operator=(ApprovalMiddlewareTag&&) noexcept = default;
};

/// Probes `mw` once at registration or composition time (never during MCP handshakes).
/// Not `noexcept`: if a host supplies a callable whose copy constructor throws in an
/// exception-enabled build, the exception is caught cleanly rather than calling `std::terminate`.
[[nodiscard]] inline bool is_approval_middleware(const CommandMiddleware& mw) {
    if (!mw) {
        return false;
    }
    struct ProbeGuard {
        bool* previous;
        explicit ProbeGuard(bool* target) noexcept : previous(approval_copy_probe) {
            approval_copy_probe = target;
        }
        ~ProbeGuard() noexcept { approval_copy_probe = previous; }
        ProbeGuard(const ProbeGuard&) = delete;
        ProbeGuard& operator=(const ProbeGuard&) = delete;
    };

    bool detected = false;
    const ProbeGuard guard(&detected);
#if AFD_HAS_EXCEPTIONS
    try {
        const CommandMiddleware probe_copy(mw);
        (void)probe_copy;
    } catch (...) {
        return false;
    }
#else
    const CommandMiddleware probe_copy(mw);
    (void)probe_copy;
#endif
    return detected;
}

} // namespace detail
} // namespace v0_3
} // namespace afd
