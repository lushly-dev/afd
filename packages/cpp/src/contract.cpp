#include "afd/contract.hpp"

namespace afd {
inline namespace v0_3 {

std::optional<std::string_view> supported_profile_version(std::string_view id) noexcept {
    for (const auto& entry : cpp_supported_profiles) {
        if (entry.id == id) {
            return entry.version;
        }
    }
    return std::nullopt;
}

Json build_server_contract(const std::map<std::string, std::string, std::less<>>& profiles,
                           std::string_view version) {
    Json profile_map = Json::object();
    for (const auto& [id, profile_version] : profiles) {
        if (!profile_version.empty()) {
            profile_map[id] = Json{{"version", profile_version}};
        }
    }
    return Json{
        {"version", std::string(version)},
        {"profiles", std::move(profile_map)},
    };
}

std::optional<ServerContract> parse_server_contract(const Json* meta) {
    if (!meta || !meta->is_object()) {
        return std::nullopt;
    }
    const auto it = meta->find(std::string(contract_meta_key));
    if (it == meta->end() || !it->is_object()) {
        return std::nullopt;
    }
    const auto ver_it = it->find("version");
    if (ver_it == it->end() || !ver_it->is_string() ||
        ver_it->get_ref<const std::string&>().empty()) {
        return std::nullopt;
    }
    const auto profiles_it = it->find("profiles");
    if (profiles_it == it->end() || !profiles_it->is_object()) {
        return std::nullopt;
    }

    ServerContract contract;
    contract.version = ver_it->get_ref<const std::string&>();
    for (const auto& [id, entry] : profiles_it->items()) {
        if (!entry.is_object()) {
            continue;
        }
        const auto entry_ver = entry.find("version");
        if (entry_ver == entry.end() || !entry_ver->is_string() ||
            entry_ver->get_ref<const std::string&>().empty()) {
            continue;
        }
        contract.profiles.insert_or_assign(
            id, ServerContractProfile{.version = entry_ver->get_ref<const std::string&>()});
    }
    return contract;
}

} // namespace v0_3
} // namespace afd
