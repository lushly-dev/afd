// RTTI-free, exception-safe detection of AFD approval and journal middleware inside
// `CommandMiddleware` (`std::function`), including inside `compose_middleware`.
#pragma once

#include "afd/command.hpp"

#include "detail/exceptions.hpp"

namespace afd {
inline namespace v0_3 {
namespace detail {

/// Captured by value in the middleware of one `Kind` (and in a `compose_middleware` holding one).
/// Copying a `CommandMiddleware` carrying this tag sets `*probe = true` without invoking the
/// middleware or requiring RTTI; each `Kind` has its own probe, so tags never see each other.
template <class Kind>
struct MiddlewareTag {
    static inline thread_local bool* probe = nullptr;

    MiddlewareTag() noexcept = default;
    MiddlewareTag(const MiddlewareTag&) noexcept { mark(); }
    MiddlewareTag(MiddlewareTag&&) noexcept { mark(); }
    MiddlewareTag& operator=(const MiddlewareTag&) noexcept = default;
    MiddlewareTag& operator=(MiddlewareTag&&) noexcept = default;
    ~MiddlewareTag() = default;

private:
    static void mark() noexcept {
        if (probe) {
            *probe = true;
        }
    }
};

/// Probes `mw` once at registration or composition time (never during MCP handshakes).
/// Not `noexcept`: if a host supplies a callable whose copy constructor throws in an
/// exception-enabled build, the exception is caught cleanly rather than calling `std::terminate`.
template <class Kind>
[[nodiscard]] bool has_middleware_tag(const CommandMiddleware& mw) {
    if (!mw) {
        return false;
    }
    struct ProbeGuard {
        bool* previous;
        explicit ProbeGuard(bool* target) noexcept : previous(MiddlewareTag<Kind>::probe) {
            MiddlewareTag<Kind>::probe = target;
        }
        ~ProbeGuard() noexcept { MiddlewareTag<Kind>::probe = previous; }
        ProbeGuard(const ProbeGuard&) = delete;
        ProbeGuard& operator=(const ProbeGuard&) = delete;
        ProbeGuard(ProbeGuard&&) = delete;
        ProbeGuard& operator=(ProbeGuard&&) = delete;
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

struct ApprovalMiddlewareKind {};
struct JournalMiddlewareKind {};

/// Captured by `create_approval_middleware`.
using ApprovalMiddlewareTag = MiddlewareTag<ApprovalMiddlewareKind>;
/// Captured by `create_journal_middleware`.
using JournalMiddlewareTag = MiddlewareTag<JournalMiddlewareKind>;

/// Whether `mw` is, or composes, an AFD approval middleware.
[[nodiscard]] inline bool is_approval_middleware(const CommandMiddleware& mw) {
    return has_middleware_tag<ApprovalMiddlewareKind>(mw);
}

/// Whether `mw` is, or composes, an AFD journal middleware.
[[nodiscard]] inline bool is_journal_middleware(const CommandMiddleware& mw) {
    return has_middleware_tag<JournalMiddlewareKind>(mw);
}

} // namespace detail
} // namespace v0_3
} // namespace afd
