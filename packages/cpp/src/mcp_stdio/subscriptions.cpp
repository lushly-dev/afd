#include "mcp_stdio/subscriptions.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "detail/exceptions.hpp"
#include "detail/json_io.hpp"

namespace afd {
inline namespace v0_3 {
namespace mcp {
namespace {

constexpr std::string_view server_info_meta_key = "io.modelcontextprotocol/serverInfo";
constexpr double max_safe_integer = 9007199254740991.0;

/// RFC 6749 §3.3 / `spec/authorization.md` M3.2 OAuth scope token:
/// one or more of `%x21 / %x23-5B / %x5D-7E`.
bool is_scope_token(std::string_view token) noexcept {
    if (token.empty()) {
        return false;
    }
    for (const char ch : token) {
        const auto byte = static_cast<unsigned char>(ch);
        const bool ok =
            byte == 0x21U || (byte >= 0x23U && byte <= 0x5BU) || (byte >= 0x5DU && byte <= 0x7EU);
        if (!ok) {
            return false;
        }
    }
    return true;
}

Expected<std::int64_t> read_positive_int_field(const Json& raw, std::string_view json_name,
                                               std::int64_t fallback) {
    const auto it = raw.find(std::string(json_name));
    if (it == raw.end()) {
        return fallback;
    }
    const Json& val = *it;
    // Check `is_number_unsigned()` BEFORE `is_number_integer()` because nlohmann::json's
    // `is_number_integer()` returns true for both signed and unsigned integers.
    if (val.is_number_unsigned()) {
        const auto v = val.get<std::uint64_t>();
        if (v < 1U || v > static_cast<std::uint64_t>((std::numeric_limits<std::int64_t>::max)())) {
            return unexpected("resourceSubscriptions." + std::string(json_name) +
                              " must be a positive integer");
        }
        return static_cast<std::int64_t>(v);
    }
    if (val.is_number_integer()) {
        const auto v = val.get<std::int64_t>();
        if (v < 1) {
            return unexpected("resourceSubscriptions." + std::string(json_name) +
                              " must be a positive integer");
        }
        return v;
    }
    if (val.is_number_float()) {
        const double d = val.get<double>();
        if (!std::isfinite(d) || d < 1.0 || d > max_safe_integer || std::trunc(d) != d) {
            return unexpected("resourceSubscriptions." + std::string(json_name) +
                              " must be a positive integer");
        }
        return static_cast<std::int64_t>(d);
    }
    return unexpected("resourceSubscriptions." + std::string(json_name) +
                      " must be a positive integer");
}

std::optional<std::string> make_id_key(const Json& id) {
    if (id.is_string()) {
        return "s:" + id.get_ref<const std::string&>();
    }
    // Check `is_number_unsigned()` BEFORE `is_number_integer()` so uint64 values above INT64_MAX
    // (e.g. 18446744073709551615) never wrap to signed negative IDs (e.g. -1).
    if (id.is_number_unsigned()) {
        const auto v = id.get<std::uint64_t>();
        if (v <= static_cast<std::uint64_t>((std::numeric_limits<std::int64_t>::max)())) {
            return "i:" + std::to_string(static_cast<std::int64_t>(v));
        }
        return "u:" + std::to_string(v);
    }
    if (id.is_number_integer()) {
        return "i:" + std::to_string(id.get<std::int64_t>());
    }
    if (id.is_number_float()) {
        const double d = id.get<double>();
        if (!std::isfinite(d)) {
            return std::nullopt;
        }
        if (d >= -max_safe_integer && d <= max_safe_integer && std::trunc(d) == d) {
            return "i:" + std::to_string(static_cast<std::int64_t>(d));
        }
        return "f:" + wire::serialize(id);
    }
    return std::nullopt;
}

std::string build_ack_frame(const Json& id, const std::vector<std::string>& uris) {
    return wire::serialize(Json{
        {"jsonrpc", "2.0"},
        {"method", "notifications/subscriptions/acknowledged"},
        {"params",
         {{"notifications", {{"resourceSubscriptions", uris}}},
          {"_meta", {{std::string(subscription_id_meta_key), id}}}}},
    });
}

std::string build_modern_update_frame(const Json& id, std::string_view uri) {
    return wire::serialize(Json{
        {"jsonrpc", "2.0"},
        {"method", "notifications/resources/updated"},
        {"params",
         {{"uri", std::string(uri)}, {"_meta", {{std::string(subscription_id_meta_key), id}}}}},
    });
}

std::string build_legacy_update_frame(std::string_view uri) {
    return wire::serialize(Json{
        {"jsonrpc", "2.0"},
        {"method", "notifications/resources/updated"},
        {"params", {{"uri", std::string(uri)}}},
    });
}

std::string build_listen_complete_frame(const Json& id, const Json& server_info) {
    return wire::serialize(Json{
        {"jsonrpc", "2.0"},
        {"id", id},
        {"result",
         {{"resultType", "complete"},
          {"_meta",
           {{std::string(subscription_id_meta_key), id},
            {std::string(server_info_meta_key), server_info}}}}},
    });
}

bool is_skill_uri(std::string_view uri) {
    const auto scheme = surface::uri_scheme_lower(uri);
    return scheme.has_value() && *scheme == "skill";
}

} // namespace

NotificationUriCheck validate_notification_uri(std::string_view uri) {
    auto scheme = surface::validate_resource_uri(uri);
    if (!scheme) {
        return {.ok = false, .reason = NotificationUriRejection::invalid_uri};
    }
    if (*scheme == "skill") {
        return {.ok = false, .reason = NotificationUriRejection::skill_uri_forbidden};
    }
    return {.ok = true, .reason = std::nullopt};
}

std::optional<std::string>
validate_audience_descriptor(const ResourceUpdateAudienceDescriptor& descriptor) {
    if (!descriptor.principals && !descriptor.scopes) {
        return std::string("audience descriptor must specify principals, scopes, or both");
    }
    if (descriptor.principals) {
        if (descriptor.principals->empty()) {
            return std::string("audience.principals must be a non-empty array");
        }
        for (std::size_t i = 0; i < descriptor.principals->size(); ++i) {
            const auto& entry = (*descriptor.principals)[i];
            if (entry.issuer.empty()) {
                return "audience.principals[" + std::to_string(i) +
                       "].issuer must be a non-empty string";
            }
            if (!entry.subject && !entry.client_id) {
                return "audience.principals[" + std::to_string(i) +
                       "] must specify subject, clientId, or both";
            }
            if (entry.subject && entry.subject->empty()) {
                return "audience.principals[" + std::to_string(i) +
                       "].subject must be a non-empty string";
            }
            if (entry.client_id && entry.client_id->empty()) {
                return "audience.principals[" + std::to_string(i) +
                       "].clientId must be a non-empty string";
            }
        }
    }
    if (descriptor.scopes) {
        if (descriptor.scopes->empty()) {
            return std::string("audience.scopes must be a non-empty array");
        }
        for (std::size_t i = 0; i < descriptor.scopes->size(); ++i) {
            if (!is_scope_token((*descriptor.scopes)[i])) {
                return "audience.scopes[" + std::to_string(i) +
                       "] must be a valid OAuth scope token";
            }
        }
    }
    return std::nullopt;
}

Expected<ResourceUpdateAudienceDescriptor> parse_audience_descriptor(const Json& raw) {
    if (!raw.is_object()) {
        return unexpected(std::string("audience descriptor must be a plain object"));
    }
    for (auto it = raw.begin(); it != raw.end(); ++it) {
        if (it.key() != "principals" && it.key() != "scopes") {
            return unexpected("audience descriptor contains unrecognized key \"" + it.key() + "\"");
        }
    }
    const auto principals_it = raw.find("principals");
    const auto scopes_it = raw.find("scopes");
    if (principals_it == raw.end() && scopes_it == raw.end()) {
        return unexpected(
            std::string("audience descriptor must specify principals, scopes, or both"));
    }

    ResourceUpdateAudienceDescriptor out;
    if (principals_it != raw.end()) {
        if (!principals_it->is_array() || principals_it->empty()) {
            return unexpected(std::string("audience.principals must be a non-empty array"));
        }
        std::vector<ResourceAudiencePrincipal> principals;
        principals.reserve(principals_it->size());
        for (std::size_t i = 0; i < principals_it->size(); ++i) {
            const Json& entry = (*principals_it)[i];
            if (!entry.is_object()) {
                return unexpected("audience.principals[" + std::to_string(i) +
                                  "] must be a plain object");
            }
            for (auto kt = entry.begin(); kt != entry.end(); ++kt) {
                if (kt.key() != "issuer" && kt.key() != "subject" && kt.key() != "clientId") {
                    return unexpected("audience.principals[" + std::to_string(i) +
                                      "] contains unrecognized key \"" + kt.key() + "\"");
                }
            }
            const auto iss_it = entry.find("issuer");
            if (iss_it == entry.end() || !iss_it->is_string() ||
                iss_it->get_ref<const std::string&>().empty()) {
                return unexpected("audience.principals[" + std::to_string(i) +
                                  "].issuer must be a non-empty string");
            }
            const auto sub_it = entry.find("subject");
            const auto cid_it = entry.find("clientId");
            if (sub_it == entry.end() && cid_it == entry.end()) {
                return unexpected("audience.principals[" + std::to_string(i) +
                                  "] must specify subject, clientId, or both");
            }
            ResourceAudiencePrincipal principal{.issuer = iss_it->get<std::string>(),
                                                .subject = std::nullopt,
                                                .client_id = std::nullopt};
            if (sub_it != entry.end()) {
                if (!sub_it->is_string() || sub_it->get_ref<const std::string&>().empty()) {
                    return unexpected("audience.principals[" + std::to_string(i) +
                                      "].subject must be a non-empty string");
                }
                principal.subject = sub_it->get<std::string>();
            }
            if (cid_it != entry.end()) {
                if (!cid_it->is_string() || cid_it->get_ref<const std::string&>().empty()) {
                    return unexpected("audience.principals[" + std::to_string(i) +
                                      "].clientId must be a non-empty string");
                }
                principal.client_id = cid_it->get<std::string>();
            }
            principals.push_back(std::move(principal));
        }
        out.principals = std::move(principals);
    }

    if (scopes_it != raw.end()) {
        if (!scopes_it->is_array() || scopes_it->empty()) {
            return unexpected(std::string("audience.scopes must be a non-empty array"));
        }
        std::vector<std::string> scopes;
        scopes.reserve(scopes_it->size());
        for (std::size_t i = 0; i < scopes_it->size(); ++i) {
            const Json& item = (*scopes_it)[i];
            if (!item.is_string() || !is_scope_token(item.get_ref<const std::string&>())) {
                return unexpected("audience.scopes[" + std::to_string(i) +
                                  "] must be a valid OAuth scope token");
            }
            scopes.push_back(item.get<std::string>());
        }
        out.scopes = std::move(scopes);
    }
    return out;
}

bool matches_audience_descriptor(const ResourceUpdateAudienceDescriptor& descriptor,
                                 const std::optional<PrincipalCredentials>& credentials) {
    if (!credentials) {
        return false;
    }
    if (validate_audience_descriptor(descriptor).has_value()) {
        return false;
    }
    if (descriptor.principals) {
        const bool matched =
            std::any_of(descriptor.principals->begin(), descriptor.principals->end(),
                        [&](const ResourceAudiencePrincipal& entry) {
                            return entry.issuer == credentials->issuer &&
                                   (!entry.subject || *entry.subject == credentials->subject) &&
                                   (!entry.client_id || *entry.client_id == credentials->client_id);
                        });
        if (!matched) {
            return false;
        }
    }
    if (descriptor.scopes) {
        for (const auto& required_scope : *descriptor.scopes) {
            if (std::find(credentials->scopes.begin(), credentials->scopes.end(), required_scope) ==
                credentials->scopes.end()) {
                return false;
            }
        }
    }
    return true;
}

Expected<ResourceSubscriptionConfig> parse_resource_subscription_config(const Json& raw) {
    if (!raw.is_object()) {
        return unexpected(
            std::string("resourceSubscriptions must be an object with enabled: true"));
    }
    const auto enabled_it = raw.find("enabled");
    if (enabled_it == raw.end() || !enabled_it->is_boolean() || !enabled_it->get<bool>()) {
        return unexpected(
            std::string("resourceSubscriptions.enabled must be true when configured"));
    }
    ResourceSubscriptionConfig cfg;
    cfg.enabled = true;

    auto max_sub = read_positive_int_field(raw, "maxSubscriptions", default_max_subscriptions);
    if (!max_sub) {
        return unexpected(max_sub.error());
    }
    cfg.max_subscriptions = *max_sub;

    auto max_pp = read_positive_int_field(raw, "maxSubscriptionsPerPrincipal",
                                          default_max_subscriptions_per_principal);
    if (!max_pp) {
        return unexpected(max_pp.error());
    }
    cfg.max_subscriptions_per_principal = *max_pp;

    auto max_uris =
        read_positive_int_field(raw, "maxUrisPerSubscription", default_max_uris_per_subscription);
    if (!max_uris) {
        return unexpected(max_uris.error());
    }
    cfg.max_uris_per_subscription = *max_uris;

    auto max_life =
        read_positive_int_field(raw, "maxStreamLifetimeMs", default_max_stream_lifetime_ms);
    if (!max_life) {
        return unexpected(max_life.error());
    }
    cfg.max_stream_lifetime_ms = *max_life;

    auto max_pending = read_positive_int_field(raw, "maxPendingEvents", default_max_pending_events);
    if (!max_pending) {
        return unexpected(max_pending.error());
    }
    cfg.max_pending_events = *max_pending;

    return cfg;
}

namespace surface {

std::optional<std::string>
validate_subscription_config(const std::optional<ResourceSubscriptionConfig>& config,
                             bool has_provider) {
    if (!config) {
        return std::nullopt;
    }
    if (!config->enabled) {
        return std::string("resource_subscriptions.enabled must be true when configured");
    }
    if (!has_provider) {
        return std::string("resource_subscriptions requires a ResourceProvider (skills-only "
                           "servers cannot enable subscriptions)");
    }
    if (config->max_subscriptions < 1) {
        return std::string("resource_subscriptions.max_subscriptions (maxSubscriptions) must be a "
                           "positive integer");
    }
    if (config->max_subscriptions_per_principal < 1) {
        return std::string("resource_subscriptions.max_subscriptions_per_principal "
                           "(maxSubscriptionsPerPrincipal) must be a positive integer");
    }
    if (config->max_uris_per_subscription < 1) {
        return std::string("resource_subscriptions.max_uris_per_subscription "
                           "(maxUrisPerSubscription) must be a positive integer");
    }
    if (config->max_stream_lifetime_ms < 1) {
        return std::string("resource_subscriptions.max_stream_lifetime_ms (maxStreamLifetimeMs) "
                           "must be a positive integer");
    }
    if (config->max_pending_events < 1) {
        return std::string("resource_subscriptions.max_pending_events (maxPendingEvents) must be a "
                           "positive integer");
    }
    return std::nullopt;
}

SubscriptionHub::SubscriptionHub(std::optional<ResourceSubscriptionConfig> config, Json server_info,
                                 std::function<void(std::string_view)> on_error,
                                 std::vector<ContextField> context_fields,
                                 std::vector<CompiledSchema> context_schemas)
    : enabled_(config.has_value() && config->enabled),
      config_(config ? std::move(*config) : ResourceSubscriptionConfig{}),
      server_info_(std::move(server_info)), on_error_(std::move(on_error)),
      context_fields_(std::move(context_fields)), context_schemas_(std::move(context_schemas)) {}

std::size_t SubscriptionHub::active_slot_count() const {
    const std::lock_guard lock(mutex_);
    return open_slots_;
}

void SubscriptionHub::report_error(std::string_view message) const noexcept {
    if (!on_error_) {
        return;
    }
#if AFD_HAS_EXCEPTIONS
    try {
        on_error_(message);
    } catch (...) {
    }
#else
    on_error_(message);
#endif
}

void SubscriptionHub::attach_transport() {
    const std::lock_guard lock(mutex_);
    transport_attached_ = true;
    transport_disconnected_ = false;
    transport_stopping_ = false;
    cv_.notify_all();
}

void SubscriptionHub::disconnect_transport() {
    const std::lock_guard lock(mutex_);
    transport_disconnected_ = true;
    release_all_locked();
    cv_.notify_all();
}

void SubscriptionHub::detach_transport() {
    const std::lock_guard lock(mutex_);
    transport_stopping_ = true;
    transport_disconnected_ = true;
    transport_attached_ = false;
    release_all_locked();
    cv_.notify_all();
}

void SubscriptionHub::purge_legacy_pending_locked(std::string_view uri) noexcept {
    legacy_.pending_updates.erase(
        std::remove_if(legacy_.pending_updates.begin(), legacy_.pending_updates.end(),
                       [uri](const LegacyPendingFrame& item) { return item.uri == uri; }),
        legacy_.pending_updates.end());
}

void SubscriptionHub::release_all_locked() noexcept {
    for (auto& [key, sub] : modern_active_) {
        (void)key;
        sub->closed = true;
        sub->pending_updates.clear();
    }
    modern_active_.clear();
    legacy_.pending_updates.clear();
    legacy_.uris.clear();
    open_slots_ = 0;
}

bool SubscriptionHub::has_ready_outbound_locked() const noexcept {
    if (!final_frames_.empty()) {
        return true;
    }
    if (!legacy_.in_flight && !legacy_.pending_updates.empty()) {
        return true;
    }
    for (const auto& [key, sub] : modern_active_) {
        (void)key;
        if (sub->ack_delivered && !sub->closed && !sub->in_flight &&
            !sub->pending_updates.empty()) {
            return true;
        }
    }
    return false;
}

void SubscriptionHub::run_writer(const std::function<bool(const std::string&)>& write,
                                 const std::function<void()>& on_write_failure) {
    while (true) {
        std::string frame;
        std::shared_ptr<ModernSub> modern_sub;
        bool is_legacy = false;
        {
            std::unique_lock lock(mutex_);
            cv_.wait(lock, [&] { return has_ready_outbound_locked() || transport_stopping_; });

            if (!final_frames_.empty()) {
                frame = std::move(final_frames_.front());
                final_frames_.pop_front();
            } else if (transport_stopping_) {
                break;
            } else {
                // Round-robin across ready modern subscriptions so no single stream starves peers.
                const std::size_t count = modern_active_.size();
                if (count > 0U) {
                    const std::size_t start = next_modern_cursor_ % count;
                    std::size_t idx = 0U;
                    auto it = modern_active_.begin();
                    std::advance(it, static_cast<std::ptrdiff_t>(start));
                    for (std::size_t tried = 0U; tried < count; ++tried) {
                        if (it == modern_active_.end()) {
                            it = modern_active_.begin();
                        }
                        auto& candidate = it->second;
                        if (candidate->ack_delivered && !candidate->closed &&
                            !candidate->in_flight && !candidate->pending_updates.empty()) {
                            modern_sub = candidate;
                            frame = std::move(candidate->pending_updates.front());
                            candidate->pending_updates.pop_front();
                            candidate->in_flight = true;
                            idx = (start + tried + 1U) % count;
                            next_modern_cursor_ = idx;
                            break;
                        }
                        ++it;
                    }
                }
                if (!modern_sub && !legacy_.in_flight && !legacy_.pending_updates.empty()) {
                    frame = std::move(legacy_.pending_updates.front().frame);
                    legacy_.pending_updates.pop_front();
                    legacy_.in_flight = true;
                    is_legacy = true;
                }
                if (frame.empty()) {
                    continue;
                }
            }
        }

        const bool ok = write(frame);
        bool failed = false;
        {
            const std::lock_guard lock(mutex_);
            if (modern_sub) {
                modern_sub->in_flight = false;
            } else if (is_legacy) {
                legacy_.in_flight = false;
            }
            if (!ok) {
                transport_stopping_ = true;
                transport_attached_ = false;
                final_frames_.clear();
                release_all_locked();
                failed = true;
            }
            cv_.notify_all();
        }
        if (failed) {
            if (on_write_failure) {
                on_write_failure();
            }
            break;
        }
    }
}

Expected<ResourceSubscriptionCaller, RpcOutcome>
SubscriptionHub::resolve_caller(const Json& params, const RequestInfo& info,
                                const ContextHook& context_hook,
                                std::optional<std::string_view> error_uri) const {
    CommandContext ctx;
    ctx.surface = Interface::mcp;
    ctx.actor = Actor{.kind = ActorKind::agent};

    if (context_hook) {
#if AFD_HAS_EXCEPTIONS
        try {
            context_hook(ctx, info);
        } catch (const std::exception& e) {
            report_error(e.what());
            return unexpected(RpcOutcome::error(-32603, "Internal error"));
        } catch (...) {
            report_error("context_hook threw an unknown exception");
            return unexpected(RpcOutcome::error(-32603, "Internal error"));
        }
#else
        context_hook(ctx, info);
#endif
    }

    const Json meta = params.is_object() && params.contains("_meta") && params["_meta"].is_object()
                          ? params["_meta"]
                          : Json::object();

    Json validated_fields = Json::object();
    const auto fail_field = [&](const ContextField& field, std::string message) {
        Json data{{"field", field.name}, {"meta", field.meta}};
        if (error_uri) {
            data["uri"] = std::string(*error_uri);
        }
        return unexpected(RpcOutcome::error(-32602, std::move(message), std::move(data)));
    };

    for (std::size_t i = 0; i < context_fields_.size() && i < context_schemas_.size(); ++i) {
        const ContextField& field = context_fields_[i];
        const Json* raw_value = nullptr;

        // Trusted host-supplied context values in `ctx.extra` win over `_meta` (RS3).
        if (ctx.extra.is_object()) {
            const auto trusted_it = ctx.extra.find(field.name);
            if (trusted_it != ctx.extra.end()) {
                if (!trusted_it->is_null()) {
                    raw_value = &*trusted_it;
                }
            } else {
                const auto meta_it = meta.find(field.meta);
                if (meta_it != meta.end() && !meta_it->is_null()) {
                    raw_value = &*meta_it;
                }
            }
        } else {
            const auto meta_it = meta.find(field.meta);
            if (meta_it != meta.end() && !meta_it->is_null()) {
                raw_value = &*meta_it;
            }
        }

        if (raw_value == nullptr) {
            if (field.required) {
                return fail_field(field, "Context field '" + field.name + "' (" + field.meta +
                                             ") is required");
            }
            continue;
        }

        auto parsed = context_schemas_[i].validate(*raw_value);
        if (!parsed) {
            return fail_field(field, "Context field '" + field.name + "' (" + field.meta +
                                         ") is not valid");
        }
        validated_fields[field.name] = std::move(*parsed);
    }

    return ResourceSubscriptionCaller{
        .credentials = std::move(ctx.credentials),
        .actor = std::move(ctx.actor),
        .context_fields = std::move(validated_fields),
    };
}

bool SubscriptionHub::eval_can_subscribe(std::string_view uri,
                                         const ResourceSubscriptionCaller& caller) const {
    if (!config_.can_subscribe) {
        return true;
    }
#if AFD_HAS_EXCEPTIONS
    try {
        return config_.can_subscribe(uri, caller);
    } catch (const std::exception& e) {
        report_error(e.what());
        return false;
    } catch (...) {
        report_error("can_subscribe threw an unknown exception");
        return false;
    }
#else
    return config_.can_subscribe(uri, caller);
#endif
}

bool SubscriptionHub::matches_selector(
    const ResourceSubscriptionCaller& caller,
    const std::optional<ResourceAudienceSelector>& selector) const {
    if (!selector) {
        return true;
    }
    if (const auto* desc = selector->descriptor()) {
        return matches_audience_descriptor(*desc, caller.credentials);
    }
    const auto* pred = selector->predicate();
    if (pred == nullptr || !*pred) {
        return false;
    }
#if AFD_HAS_EXCEPTIONS
    try {
        return (*pred)(caller);
    } catch (const std::exception& e) {
        report_error(e.what());
        return false;
    } catch (...) {
        report_error("audience predicate threw an unknown exception");
        return false;
    }
#else
    return (*pred)(caller);
#endif
}

SubscriptionHub::ModernAdmission SubscriptionHub::admit_modern_listen(
    const Json& id, const Json& params, const RequestInfo& info, const ContextHook& context_hook,
    const CancellationToken& cancellation, bool defer_ack_delivery) {
    const auto fail = [](int code, std::string message, Json data = nullptr) -> ModernAdmission {
        return {.ok = false,
                .cancelled = false,
                .error_code = code,
                .error_message = std::move(message),
                .error_data = std::move(data),
                .ack_line = {},
                .sub = nullptr};
    };

    {
        const std::lock_guard lock(mutex_);
        if (!transport_attached_) {
            return fail(-32603, "Resource subscriptions require an active stdio transport "
                                "(StdioServer::serve)");
        }
        if (transport_disconnected_ || transport_stopping_) {
            return fail(-32603, "Connection is closed");
        }
    }

    const auto key = make_id_key(id);
    if (!key) {
        return fail(-32600,
                    "Invalid Request: subscriptions/listen requires a string or numeric id");
    }

    // Step 2: Request parameter, URI syntax, and declared context-field validation (-32602).
    if (!params.is_object()) {
        return fail(-32602, "Invalid params: notifications.resourceSubscriptions is required");
    }
    const auto notifications_it = params.find("notifications");
    if (notifications_it == params.end() || !notifications_it->is_object()) {
        return fail(-32602, "Invalid params: notifications.resourceSubscriptions is required");
    }
    const auto uris_it = notifications_it->find("resourceSubscriptions");
    if (uris_it == notifications_it->end() || !uris_it->is_array() || uris_it->empty()) {
        return fail(
            -32602,
            "Invalid params: notifications.resourceSubscriptions must be a non-empty array");
    }
    if (uris_it->size() > static_cast<std::size_t>(config_.max_uris_per_subscription)) {
        return fail(-32602, "Too many URIs in subscriptions/listen (maximum " +
                                std::to_string(config_.max_uris_per_subscription) + ")");
    }
    for (const auto& item : *uris_it) {
        if (!item.is_string() ||
            !surface::validate_resource_uri(item.get_ref<const std::string&>())) {
            return fail(-32602, "Invalid resource URI");
        }
    }

    auto caller_res = resolve_caller(params, info, context_hook, std::nullopt);
    if (!caller_res) {
        return fail(caller_res.error().error_code, std::move(caller_res.error().error_message),
                    std::move(caller_res.error().error_data));
    }

    // Step 3: Per-URI admission & deduplication (exact strings; ASCII case-insensitive skill://).
    std::vector<std::string> deduped;
    deduped.reserve(uris_it->size());
    std::set<std::string, std::less<>> seen;
    for (const auto& item : *uris_it) {
        const auto& uri = item.get_ref<const std::string&>();
        if (seen.insert(uri).second) {
            deduped.push_back(uri);
        }
    }

    std::vector<std::string> honored;
    honored.reserve(deduped.size());
    for (const auto& uri : deduped) {
        if (is_skill_uri(uri)) {
            continue;
        }
        if (eval_can_subscribe(uri, *caller_res)) {
            honored.push_back(uri);
        }
    }

    if (honored.empty()) {
        return fail(-32602, "No requested resource URIs were honored for subscription");
    }

    if (cancellation.is_cancelled()) {
        return {.ok = false, .cancelled = true};
    }

    // Step 4: Capacity check (-32603) and slot reservation.
    std::string ack_line = build_ack_frame(id, honored);
    auto sub = std::make_shared<ModernSub>();
    sub->id_key = *key;
    sub->id = id;
    sub->uris.insert(honored.begin(), honored.end());
    sub->caller = std::move(*caller_res);
    sub->ack_delivered = !defer_ack_delivery;

    {
        const std::lock_guard lock(mutex_);
        if (cancellation.is_cancelled()) {
            return {.ok = false, .cancelled = true};
        }
        if (!transport_attached_) {
            return fail(-32603, "Resource subscriptions require an active stdio transport "
                                "(StdioServer::serve)");
        }
        if (transport_disconnected_ || transport_stopping_) {
            return fail(-32603, "Connection is closed");
        }
        if (modern_active_.contains(*key)) {
            return fail(-32602, "Duplicate active subscriptions/listen request id");
        }
        if (open_slots_ >= static_cast<std::size_t>(config_.max_subscriptions)) {
            return fail(-32603, "Subscription limit reached");
        }
        modern_active_.emplace(*key, sub);
        open_slots_ += 1U;
    }

    return {.ok = true,
            .cancelled = false,
            .error_code = 0,
            .error_message = {},
            .error_data = nullptr,
            .ack_line = std::move(ack_line),
            .sub = std::move(sub)};
}

void SubscriptionHub::mark_ack_delivered(const std::shared_ptr<ModernSub>& sub, bool write_ok) {
    if (!sub) {
        return;
    }
    const std::lock_guard lock(mutex_);
    if (!write_ok) {
        if (!sub->closed) {
            sub->closed = true;
            sub->pending_updates.clear();
            if (const auto it = modern_active_.find(sub->id_key);
                it != modern_active_.end() && it->second == sub) {
                modern_active_.erase(it);
                if (open_slots_ > 0U) {
                    open_slots_ -= 1U;
                }
            }
        }
        sub->complete_after_ack = false;
        cv_.notify_all();
        return;
    }
    if (sub->complete_after_ack) {
        sub->complete_after_ack = false;
        if (transport_attached_ && !transport_stopping_) {
            final_frames_.push_back(build_listen_complete_frame(sub->id, server_info_));
        }
    } else if (!sub->closed) {
        sub->ack_delivered = true;
    }
    cv_.notify_all();
}

bool SubscriptionHub::cancel_modern(const Json& id) {
    const auto key = make_id_key(id);
    if (!key) {
        return false;
    }
    const std::lock_guard lock(mutex_);
    const auto it = modern_active_.find(*key);
    if (it == modern_active_.end()) {
        return false;
    }
    auto sub = std::move(it->second);
    modern_active_.erase(it);
    sub->closed = true;
    sub->complete_after_ack = false;
    sub->pending_updates.clear();
    if (open_slots_ > 0U) {
        open_slots_ -= 1U;
    }
    cv_.notify_all();
    return true;
}

RpcOutcome SubscriptionHub::admit_legacy_subscribe(const Json& params, const RequestInfo& info,
                                                   const ContextHook& context_hook) {
    {
        const std::lock_guard lock(mutex_);
        if (!transport_attached_) {
            return RpcOutcome::error(-32603,
                                     "Resource subscriptions require an active stdio transport "
                                     "(StdioServer::serve)");
        }
        if (transport_disconnected_ || transport_stopping_) {
            return RpcOutcome::error(-32603, "Connection is closed");
        }
    }

    // Step 1: Validate params.uri and declared context fields.
    if (!params.is_object()) {
        return RpcOutcome::error(-32602, "Invalid params: uri must be a string");
    }
    const auto uri_it = params.find("uri");
    if (uri_it == params.end() || !uri_it->is_string()) {
        return RpcOutcome::error(-32602, "Invalid params: uri must be a string");
    }
    const std::string& uri = uri_it->get_ref<const std::string&>();
    if (!surface::validate_resource_uri(uri)) {
        return RpcOutcome::error(-32602, "Resource not found", Json{{"uri", uri}});
    }

    auto caller_res = resolve_caller(params, info, context_hook, std::string_view(uri));
    if (!caller_res) {
        return std::move(caller_res.error());
    }

    // Step 2: Refuse skill:// (ASCII case-insensitive) and can_subscribe refusals.
    if (is_skill_uri(uri) || !eval_can_subscribe(uri, *caller_res)) {
        return RpcOutcome::error(-32602, "Resource not found", Json{{"uri", uri}});
    }

    const std::lock_guard lock(mutex_);
    if (!transport_attached_) {
        return RpcOutcome::error(-32603, "Resource subscriptions require an active stdio transport "
                                         "(StdioServer::serve)");
    }
    if (transport_disconnected_ || transport_stopping_) {
        return RpcOutcome::error(-32603, "Connection is closed");
    }
    // Step 3: Idempotent re-subscribe BEFORE maxSubscriptions check (RS2).
    if (const auto existing = legacy_.uris.find(uri); existing != legacy_.uris.end()) {
        existing->second.generation = legacy_.next_generation++;
        existing->second.caller = std::move(*caller_res);
        purge_legacy_pending_locked(uri);
        return RpcOutcome::value(Json::object());
    }

    // Step 4: Capacity check (1 slot per distinct legacy stdio URI).
    if (open_slots_ >= static_cast<std::size_t>(config_.max_subscriptions)) {
        return RpcOutcome::error(-32603, "Subscription limit reached");
    }
    legacy_.uris.emplace(uri, LegacyEntry{.generation = legacy_.next_generation++,
                                          .caller = std::move(*caller_res)});
    open_slots_ += 1U;
    return RpcOutcome::value(Json::object());
}

RpcOutcome SubscriptionHub::legacy_unsubscribe(const Json& params) {
    if (!params.is_object()) {
        return RpcOutcome::error(-32602, "Invalid params: uri must be a string");
    }
    const auto uri_it = params.find("uri");
    if (uri_it == params.end() || !uri_it->is_string()) {
        return RpcOutcome::error(-32602, "Invalid params: uri must be a string");
    }
    const std::string& uri = uri_it->get_ref<const std::string&>();
    const std::lock_guard lock(mutex_);
    if (legacy_.uris.erase(uri) > 0U && open_slots_ > 0U) {
        open_slots_ -= 1U;
    }
    purge_legacy_pending_locked(uri);
    return RpcOutcome::value(Json::object());
}

std::optional<std::string>
SubscriptionHub::notify_resource_updated(std::string_view uri,
                                         const ResourceUpdateOptions& options) {
    // RS4: synchronous fail-fast URI and audience validation before touching any subscriber.
    const NotificationUriCheck uri_check = validate_notification_uri(uri);
    if (!uri_check.ok) {
        if (uri_check.reason == NotificationUriRejection::skill_uri_forbidden) {
            return "notify_resource_updated: skill:// URI \"" + std::string(uri) +
                   "\" is not subscribable";
        }
        return "notify_resource_updated: \"" + std::string(uri) +
               "\" is not a valid absolute resource URI";
    }
    if (options.audience) {
        if (const auto* desc = options.audience->descriptor()) {
            if (auto problem = validate_audience_descriptor(*desc)) {
                return problem;
            }
        } else {
            const auto* pred = options.audience->predicate();
            if (pred == nullptr || !*pred) {
                return std::string("notify_resource_updated: audience predicate must not be empty");
            }
        }
    }

    if (!enabled_) {
        return std::nullopt;
    }

    // Snapshot matching candidates under lock so user predicates never execute while holding
    // `mutex_`.
    struct ModernCandidate {
        std::shared_ptr<ModernSub> sub;
        ResourceSubscriptionCaller caller;
    };
    std::vector<ModernCandidate> modern_candidates;
    std::optional<LegacyEntry> legacy_candidate;

    {
        const std::lock_guard lock(mutex_);
        for (const auto& [key, sub] : modern_active_) {
            (void)key;
            if (!sub->closed && sub->uris.contains(uri)) {
                modern_candidates.push_back({.sub = sub, .caller = sub->caller});
            }
        }
        if (const auto it = legacy_.uris.find(uri); it != legacy_.uris.end()) {
            legacy_candidate = it->second;
        }
    }

    if (modern_candidates.empty() && !legacy_candidate) {
        return std::nullopt;
    }

    // Evaluate audience selector outside the lock.
    std::vector<std::shared_ptr<ModernSub>> matched_modern;
    matched_modern.reserve(modern_candidates.size());
    for (const auto& candidate : modern_candidates) {
        if (matches_selector(candidate.caller, options.audience)) {
            matched_modern.push_back(candidate.sub);
        }
    }
    const bool matched_legacy = legacy_candidate.has_value() &&
                                matches_selector(legacy_candidate->caller, options.audience);

    if (matched_modern.empty() && !matched_legacy) {
        return std::nullopt;
    }

    const auto max_pending = static_cast<std::size_t>(config_.max_pending_events);
    bool woke = false;

    {
        const std::lock_guard lock(mutex_);
        if (!transport_attached_ || transport_disconnected_ || transport_stopping_) {
            return std::nullopt;
        }
        for (const auto& sub : matched_modern) {
            if (sub->closed) {
                continue;
            }
            const auto it = modern_active_.find(sub->id_key);
            if (it == modern_active_.end() || it->second != sub) {
                continue;
            }
            // RS5 slow-reader backpressure: drop overflow, close without graceful result, release
            // capacity slot immediately.
            if (sub->pending_updates.size() >= max_pending) {
                sub->closed = true;
                sub->complete_after_ack = false;
                sub->pending_updates.clear();
                modern_active_.erase(it);
                if (open_slots_ > 0U) {
                    open_slots_ -= 1U;
                }
                woke = true;
                continue;
            }
            sub->pending_updates.push_back(build_modern_update_frame(sub->id, uri));
            woke = true;
        }
        if (matched_legacy) {
            const auto legacy_it = legacy_.uris.find(uri);
            // Verify the exact legacy registration generation still matches so a concurrent
            // re-subscribe never receives an update authorized for its previous caller (RS4).
            if (legacy_it != legacy_.uris.end() &&
                legacy_it->second.generation == legacy_candidate->generation) {
                if (legacy_.pending_updates.size() >= max_pending) {
                    legacy_.pending_updates.clear();
                    const std::size_t released = legacy_.uris.size();
                    legacy_.uris.clear();
                    open_slots_ = open_slots_ > released ? open_slots_ - released : 0U;
                    woke = true;
                } else {
                    legacy_.pending_updates.push_back(LegacyPendingFrame{
                        .uri = std::string(uri), .frame = build_legacy_update_frame(uri)});
                    woke = true;
                }
            }
        }
    }

    if (woke) {
        cv_.notify_all();
    }
    return std::nullopt;
}

void SubscriptionHub::close_subscriptions() {
    const std::lock_guard lock(mutex_);
    for (auto& [key, sub] : modern_active_) {
        (void)key;
        sub->closed = true;
        sub->pending_updates.clear();
        if (transport_attached_ && !transport_stopping_) {
            if (sub->ack_delivered) {
                final_frames_.push_back(build_listen_complete_frame(sub->id, server_info_));
            } else {
                sub->complete_after_ack = true;
            }
        }
    }
    modern_active_.clear();
    legacy_.pending_updates.clear();
    legacy_.uris.clear();
    open_slots_ = 0;
    cv_.notify_all();
}

} // namespace surface
} // namespace mcp
} // namespace v0_3
} // namespace afd
