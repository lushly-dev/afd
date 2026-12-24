// AFD contract advertisement (`_meta["dev.afd/contract"]`,
// `spec/tool-strategies.md#contract-advertisement`, #1927).
#pragma once

#include "afd/json.hpp"
#include "afd/version.hpp"

#include <array>
#include <functional>
#include <map>
#include <optional>
#include <string>
#include <string_view>

namespace afd {
inline namespace v0_3 {

/// The `_meta` key carrying the server's contract advertisement on `server/discover` and
/// `initialize`.
inline constexpr std::string_view contract_meta_key = "dev.afd/contract";

/// One entry in `cpp_supported_profiles`.
struct SupportedProfile {
    std::string_view id;
    std::string_view version;
};

/// Constant table of profiles C++ implements in full (every non-`na` capability in
/// `spec/capabilities/cpp.json` is `yes`), mapped to each profile's version in
/// `spec/registry.json`. Checked by `tests/contract_advertisement_vectors_test.cpp`.
/// `journal` is not listed yet: `single.journal-secret` is partial until #3233. The server already
/// detects a journal middleware (`CommandRegistry::has_journal_middleware`), so listing it here
/// is all advertising it takes.
inline constexpr std::array<SupportedProfile, 8> cpp_supported_profiles = {{
    {"app-calls", "1.0"},
    {"approvals", "1.0"},
    {"atomic-batch", "1.0"},
    {"idempotency", "1.0"},
    {"output-budgets", "1.0"},
    {"resource-subscriptions", "1.0"},
    {"resources-and-skills", "1.1"},
    {"streaming", "1.0"},
}};

/// Look up the version of a profile supported in full by C++, or `std::nullopt`.
[[nodiscard]] std::optional<std::string_view>
supported_profile_version(std::string_view id) noexcept;

/// One advertised profile entry inside `_meta["dev.afd/contract"].profiles`.
struct ServerContractProfile {
    std::string version;

    bool operator==(const ServerContractProfile&) const = default;
};

/// The parsed AFD contract advertised by a server on `server/discover` or `initialize`.
struct ServerContract {
    std::string version;
    std::map<std::string, ServerContractProfile, std::less<>> profiles;

    bool operator==(const ServerContract&) const = default;
};

/// Build a wire-ready JSON value for `_meta["dev.afd/contract"]` with `profiles` keys sorted in
/// ascending Unicode code-point order.
[[nodiscard]] Json
build_server_contract(const std::map<std::string, std::string, std::less<>>& profiles,
                      std::string_view version = contract_version);

/// Leniently parse `_meta["dev.afd/contract"]` from an MCP handshake `_meta` JSON object
/// (`spec/tool-strategies.md#contract-advertisement`, rules 3 and 4).
///
/// Returns `std::nullopt` when `meta` is null, the key is absent, or the whole advertisement is
/// malformed; drops malformed individual profile entries while keeping valid and unrecognized
/// profiles.
[[nodiscard]] std::optional<ServerContract> parse_server_contract(const Json* meta);

} // namespace v0_3
} // namespace afd
