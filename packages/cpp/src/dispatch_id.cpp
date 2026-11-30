#include "detail/dispatch_id.hpp"

#include <array>
#include <random>
#include <string_view>

#if defined(__EMSCRIPTEN__)
#include <emscripten.h>
#define AFD_HAS_EMSCRIPTEN_RANDOM 1
#define AFD_HAS_GETENTROPY 0
#define AFD_HAS_BCRYPT_RANDOM 0
#elif defined(__APPLE__) || defined(__linux__)
#include <sys/random.h>
#define AFD_HAS_EMSCRIPTEN_RANDOM 0
#define AFD_HAS_GETENTROPY 1
#define AFD_HAS_BCRYPT_RANDOM 0
#elif defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__)
#include <unistd.h>
#define AFD_HAS_EMSCRIPTEN_RANDOM 0
#define AFD_HAS_GETENTROPY 1
#define AFD_HAS_BCRYPT_RANDOM 0
#elif defined(_WIN32)
// The system-preferred RNG through CNG: no exception to catch, so it works with exceptions off
// (`/EHs-c-`, `_HAS_EXCEPTIONS=0`), where `std::random_device` could not be called safely.
#pragma push_macro("min")
#pragma push_macro("max")
#pragma push_macro("interface")
#undef min
#undef max
#undef interface
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
// <bcrypt.h> needs the types <windows.h> declares first.
#include <bcrypt.h>
#pragma pop_macro("interface")
#pragma pop_macro("max")
#pragma pop_macro("min")
#define AFD_HAS_EMSCRIPTEN_RANDOM 0
#define AFD_HAS_GETENTROPY 0
#define AFD_HAS_BCRYPT_RANDOM 1
#else
#define AFD_HAS_EMSCRIPTEN_RANDOM 0
#define AFD_HAS_GETENTROPY 0
#define AFD_HAS_BCRYPT_RANDOM 0
#endif

#include "detail/exceptions.hpp"
#include "detail/hmac.hpp"

#if AFD_HAS_EMSCRIPTEN_RANDOM
// clang-format off
EM_JS(int, afd_emscripten_random_bytes, (std::uint8_t* out, std::size_t size), {
    try {
        const c = globalThis.crypto;
        if (!c || typeof c.getRandomValues != 'function') {
            return 0;
        }
        let offset = 0;
        while (offset < size) {
            const chunk = Math.min(size - offset, 65536);
            const view = new Uint8Array(chunk);
            c.getRandomValues(view);
            HEAPU8.set(view, out + offset);
            offset += chunk;
        }
        return 1;
    } catch (_e) {
        return 0;
    }
});
// clang-format on
#endif

namespace afd {
inline namespace v0_3 {
namespace detail {

namespace {

bool try_system_random_bytes(std::uint8_t* out, std::size_t size) {
#if AFD_HAS_EMSCRIPTEN_RANDOM
    return afd_emscripten_random_bytes(out, size) != 0;
#elif AFD_HAS_GETENTROPY
    std::size_t offset = 0;
    while (offset < size) {
        const std::size_t chunk = (size - offset) > 256 ? 256 : (size - offset);
        if (::getentropy(out + offset, chunk) != 0) {
            return false;
        }
        offset += chunk;
    }
    return true;
#elif AFD_HAS_BCRYPT_RANDOM
    std::size_t offset = 0;
    while (offset < size) {
        const std::size_t rest = size - offset;
        const ULONG chunk = rest > 0x10000U ? 0x10000U : static_cast<ULONG>(rest);
        if (!BCRYPT_SUCCESS(
                ::BCryptGenRandom(nullptr, out + offset, chunk, BCRYPT_USE_SYSTEM_PREFERRED_RNG))) {
            return false;
        }
        offset += chunk;
    }
    return true;
#elif AFD_HAS_EXCEPTIONS
    try {
        system_random_bytes(out, size);
        return true;
    } catch (...) {
        return false;
    }
#else
    (void)out;
    (void)size;
    return false;
#endif
}

} // namespace

void system_random_bytes(std::uint8_t* out, std::size_t size) {
    std::random_device device;
    for (std::size_t i = 0; i < size;) {
        auto word = device();
        for (std::size_t b = 0; b < sizeof word && i < size; ++b, ++i) {
            out[i] = static_cast<std::uint8_t>(word & 0xFFU);
            word >>= 8;
        }
    }
}

std::optional<std::string> new_dispatch_id(const SecureRandomBytes& random_bytes) {
    std::array<std::uint8_t, 16> bytes{};
#if AFD_HAS_EXCEPTIONS
    try {
#endif
        if (random_bytes) {
            if (!random_bytes(bytes.data(), bytes.size())) {
                return std::nullopt;
            }
        } else if (!try_system_random_bytes(bytes.data(), bytes.size())) {
            return std::nullopt;
        }
#if AFD_HAS_EXCEPTIONS
    } catch (...) {
        return std::nullopt;
    }
#endif
    return base64url_encode(
        std::string_view(reinterpret_cast<const char*>(bytes.data()), bytes.size()));
}

std::optional<std::string> new_trace_id(const SecureRandomBytes& random_bytes) {
    constexpr char hex[] = "0123456789abcdef";
    std::array<std::uint8_t, 16> bytes{};
    bool non_zero = false;
#if AFD_HAS_EXCEPTIONS
    try {
#endif
        for (int attempt = 0; attempt < 64 && !non_zero; ++attempt) {
            if (random_bytes) {
                if (!random_bytes(bytes.data(), bytes.size())) {
                    return std::nullopt;
                }
            } else if (!try_system_random_bytes(bytes.data(), bytes.size())) {
                return std::nullopt;
            }
            for (const std::uint8_t byte : bytes) {
                if (byte != 0) {
                    non_zero = true;
                    break;
                }
            }
        }
#if AFD_HAS_EXCEPTIONS
    } catch (...) {
        return std::nullopt;
    }
#endif
    if (!non_zero) {
        return std::nullopt;
    }
    std::string out;
    out.reserve(32);
    for (const std::uint8_t byte : bytes) {
        out.push_back(hex[byte >> 4]);
        out.push_back(hex[byte & 0x0Fu]);
    }
    return out;
}

bool ensure_trace_id(std::optional<std::string>& trace_id) {
    if (trace_id && !trace_id->empty()) {
        return true;
    }
    trace_id = new_trace_id();
    return trace_id.has_value();
}

CommandError trace_id_entropy_error() {
    return create_error(
        error_codes::COMMAND_EXECUTION_ERROR,
        "Cannot draw a trace id: the secure random source failed",
        {.suggestion = "The system random source failed; try again later", .retryable = true});
}

} // namespace detail
} // namespace v0_3
} // namespace afd
