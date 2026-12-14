// Private: opt-in MCP resource subscriptions hub for `afd::mcp_stdio`
// (`spec/resource-subscriptions.md`, RS1 to RS5, stdio scope). Not installed.
#pragma once

#include "afd/context_fields.hpp"
#include "afd/expected.hpp"
#include "afd/json.hpp"
#include "afd/mcp_stdio.hpp"
#include "afd/schema.hpp"

#include <condition_variable>
#include <cstddef>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "mcp_stdio/resources.hpp"

namespace afd {
inline namespace v0_3 {
namespace mcp::surface {

/// Validates `options.resource_subscriptions` against `has_provider` (RS1, RS5). Returns
/// `std::nullopt` when valid (or unset), or an error naming the invalid option.
[[nodiscard]] std::optional<std::string>
validate_subscription_config(const std::optional<ResourceSubscriptionConfig>& config,
                             bool has_provider);

/// Thread-safe MCP resource subscription hub owned by `StdioServer::State`.
class SubscriptionHub {
public:
    struct ModernSub {
        std::string id_key;
        Json id;
        std::set<std::string, std::less<>> uris;
        ResourceSubscriptionCaller caller;
        bool ack_delivered = false;
        bool complete_after_ack = false;
        bool closed = false;
        bool in_flight = false;
        std::deque<std::string> pending_updates;
    };

    struct ModernAdmission {
        bool ok = false;
        bool cancelled = false;
        int error_code = 0;
        std::string error_message;
        Json error_data = nullptr;
        std::string ack_line;
        std::shared_ptr<ModernSub> sub;
    };

    using ContextHook = std::function<void(CommandContext&, const RequestInfo&)>;

    SubscriptionHub(std::optional<ResourceSubscriptionConfig> config, Json server_info,
                    std::function<void(std::string_view)> on_error,
                    std::vector<ContextField> context_fields,
                    std::vector<CompiledSchema> context_schemas);

    [[nodiscard]] bool enabled() const noexcept { return enabled_; }
    [[nodiscard]] std::size_t active_slot_count() const;

    /// Attaches a live `serve()` transport so outbound updates and graceful completion frames
    /// are pumped by `run_writer`.
    void attach_transport();

    /// Marks the `serve()` input stream disconnected on EOF, immediately releasing all active
    /// modern and legacy subscription slots and rejecting any later admission (RS2).
    void disconnect_transport();

    /// Detaches the `serve()` transport when `serve()` exits, stopping `run_writer` and releasing
    /// any remaining subscription slots.
    void detach_transport();

    /// Drains queued outbound notification and completion frames until `detach_transport()` or
    /// `write` returns `false`. Intended to run on `serve()`'s dedicated writer thread.
    void run_writer(const std::function<bool(const std::string&)>& write,
                    const std::function<void()>& on_write_failure);

    /// Admits a modern `2026-07-28` `subscriptions/listen` request in exact RS2 order (Steps 2-4).
    /// When `defer_ack_delivery` is true (`serve()`), the caller MUST write `ack_line` and call
    /// `mark_ack_delivered(admission.sub, write_ok)` afterwards so updates never overtake `ack`.
    [[nodiscard]] ModernAdmission admit_modern_listen(const Json& id, const Json& params,
                                                      const RequestInfo& info,
                                                      const ContextHook& context_hook,
                                                      const CancellationToken& cancellation,
                                                      bool defer_ack_delivery);

    /// Signals completion of the synchronous `ack` write for an admitted modern subscription.
    void mark_ack_delivered(const std::shared_ptr<ModernSub>& sub, bool write_ok);

    /// Cancels an active modern `subscriptions/listen` stream by its JSON-RPC request `id`,
    /// releasing its slot immediately (RS2). Returns true if a matching subscription was active.
    bool cancel_modern(const Json& id);

    /// Handles legacy `2025-11-25` stdio `resources/subscribe` in exact RS2 order (Steps 1-4).
    [[nodiscard]] RpcOutcome admit_legacy_subscribe(const Json& params, const RequestInfo& info,
                                                    const ContextHook& context_hook);

    /// Handles legacy `2025-11-25` stdio `resources/unsubscribe` (RS2).
    [[nodiscard]] RpcOutcome legacy_unsubscribe(const Json& params);

    /// Validates `uri` and `options.audience` synchronously (RS4) and enqueues matching updates
    /// with RS5 `max_pending_events` backpressure overflow protection.
    [[nodiscard]] std::optional<std::string>
    notify_resource_updated(std::string_view uri, const ResourceUpdateOptions& options);

    /// Gracefully completes all open modern `subscriptions/listen` streams with
    /// `SubscriptionsListenResult` while the transport is writable and releases all slots (RS2).
    void close_subscriptions();

private:
    struct LegacyEntry {
        std::uint64_t generation = 0;
        ResourceSubscriptionCaller caller;
    };

    struct LegacyPendingFrame {
        std::string uri;
        std::string frame;
    };

    struct LegacyState {
        std::uint64_t next_generation = 1;
        std::map<std::string, LegacyEntry, std::less<>> uris;
        bool in_flight = false;
        std::deque<LegacyPendingFrame> pending_updates;
    };

    void report_error(std::string_view message) const noexcept;
    [[nodiscard]] Expected<ResourceSubscriptionCaller, RpcOutcome>
    resolve_caller(const Json& params, const RequestInfo& info, const ContextHook& context_hook,
                   std::optional<std::string_view> error_uri) const;
    [[nodiscard]] bool eval_can_subscribe(std::string_view uri,
                                          const ResourceSubscriptionCaller& caller) const;
    [[nodiscard]] bool
    matches_selector(const ResourceSubscriptionCaller& caller,
                     const std::optional<ResourceAudienceSelector>& selector) const;
    [[nodiscard]] bool has_ready_outbound_locked() const noexcept;
    void purge_legacy_pending_locked(std::string_view uri) noexcept;
    void release_all_locked() noexcept;

    bool enabled_ = false;
    ResourceSubscriptionConfig config_;
    Json server_info_;
    std::function<void(std::string_view)> on_error_;
    std::vector<ContextField> context_fields_;
    std::vector<CompiledSchema> context_schemas_;

    mutable std::mutex mutex_;
    std::condition_variable cv_;
    std::size_t open_slots_ = 0;
    bool transport_attached_ = false;
    bool transport_disconnected_ = false;
    bool transport_stopping_ = false;
    std::map<std::string, std::shared_ptr<ModernSub>, std::less<>> modern_active_;
    std::size_t next_modern_cursor_ = 0;
    LegacyState legacy_;
    std::deque<std::string> final_frames_;
};

} // namespace mcp::surface
} // namespace v0_3
} // namespace afd
