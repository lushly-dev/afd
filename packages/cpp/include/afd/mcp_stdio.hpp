// An MCP server over stdio for a CommandRegistry: the opt-in `afd::mcp_stdio` target
// (CMake option AFD_BUILD_MCP_STDIO). The core `afd::afd` library stays transport-free.
//
// Newline-delimited JSON-RPC 2.0 on one connection, in both MCP eras:
//
// - MCP 2026-07-28: every request names its version and client capabilities in `_meta`, and
//   `server/discover` describes the server. Results carry `resultType`; an elicitation is an
//   `input_required` result that the client answers by retrying with `inputResponses` and the
//   signed `requestState`.
// - 2025 clients: `initialize`, `notifications/initialized` and `ping`. An elicitation is a
//   server-sent `elicitation/create` request on the same connection.
//
// It serves `tools/list` and `tools/call` for the commands exposed to MCP, by tool strategy
// (spec/tool-strategies.md: `individual`, the default, `grouped` or `lazy`), with the
// meta-tools `afd-call`, `afd-batch`, `afd-pipe`, `afd-discover` and `afd-detail`
// (spec/meta-tools.json). Every route runs the same exposure, context, confirmation and
// validation checks as a command's own tool, and a command not exposed to MCP is answered as an
// unknown one (spec/error-codes.md, D4). A meta-tool's `meta` argument carries
// `dev.afd/context` for clients that cannot set `_meta`.
//
// Every tool result carries the result as `structuredContent` and as JSON text, and a command
// with an `output_schema` advertises the CommandResult envelope as its top-level `outputSchema`
// (spec/command-metadata.md, "Structured results"). Command failures are results with
// `isError: true`, never JSON-RPC errors. `notifications/cancelled` cancels the call in flight
// through `CommandContext::cancellation`. It has no HTTP transport.
//
// Contexts (spec/tool-strategies.md, "Contexts"): with `StdioServerOptions::contexts`, a 2025
// connection keeps one context stack, which `afd-context-enter` and `afd-context-exit` change,
// and a 2026-07-28 request names its context in `_meta["dev.afd/context"]`. `tools/list` lists
// only the commands available in the active context, and a call outside it fails with
// COMMAND_NOT_IN_CONTEXT.
//
// Confirmations (spec/confirmations.md): with `confirmations` on, a command
// with `confirm_prompt` runs only after an accepted form elicitation or, under `enforce`, an
// acknowledgement (`confirm: true` in the arguments or `_meta["dev.afd/confirm"]: true`).
// `afd-batch` and `afd-pipe` take a `confirm` array of command names, and ask once, before any
// step runs, for every gated step. Approvals (spec/approvals.md): an approval middleware created
// with `.relay = afd::ApprovalRelay::mcp_elicitation` asks the human behind the client in the same
// way for a call to one command ("Asking the human over MCP"), and approves an `afd-batch` or
// `afd-pipe` up front, as a whole: one question for every gated step before any runs ("One
// approval up front for `afd-batch` and `afd-pipe`").
#pragma once

#include "afd/command.hpp"
#include "afd/contexts.hpp"
#include "afd/expected.hpp"
#include "afd/json.hpp"
#include "afd/registry.hpp"
#include "afd/runtime.hpp"

#include <cstddef>
#include <cstdint>
#include <functional>
#include <iosfwd>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

namespace afd {
inline namespace v0_3 {
namespace mcp {

/// How the server treats `confirm_prompt`.
enum class ConfirmationMode {
    /// No enforcement (the default).
    off,
    /// An accepted elicitation, or an acknowledgement from the caller.
    enforce,
    /// An accepted elicitation only.
    require_human
};

/// How `tools/list` presents the commands (spec/tool-strategies.md, "Tool lists"). Every strategy
/// lists the five meta-tools first: `afd-discover`, `afd-detail`, `afd-call`, `afd-batch`,
/// `afd-pipe` (#533). Every strategy routes every meta-tool and every exposed command by its own
/// name, so a call never depends on which tools were listed.
enum class ToolStrategy {
    /// Then one tool per command (the default).
    individual,
    /// Then one tool per group of commands, taking `{ action, params }`, in the order of each
    /// group's first command.
    grouped,
    /// Then the context tools when contexts are configured, and nothing else; the same in every
    /// context.
    lazy,
    /// Then the context tools when contexts are configured, then the command tools of
    /// `StdioServerOptions::first_class_tools` in that order; the same in every context
    /// (spec/tool-strategies.md, "Hybrid").
    hybrid
};

/// The most first-class tools a hybrid server lists (spec/tool-strategies.md, H5).
inline constexpr std::size_t max_first_class_tools = 8;

/// Default per-command deadline in milliseconds (`spec/execution-controls.md`, `defaultTimeoutMs`).
inline constexpr double default_command_timeout_ms = 30000.0;

/// The strategy's name, as `afd-help` reports it: `individual`, `grouped`, `lazy` or `hybrid`.
std::string_view tool_strategy_name(ToolStrategy strategy) noexcept;

/// A grouped tool's name for a command; `std::nullopt` or an empty name is `general`.
using GroupBy = std::function<std::optional<std::string>(const CommandDefinition& command)>;

/// Synchronous host decision for one exposed command on one listing.
using IsCommandListed = std::function<bool(const CommandDefinition&, const CommandContext&)>;

/// The `_meta` key a client sets to `true` to acknowledge a confirm-gated call.
inline constexpr std::string_view confirm_meta_key = "dev.afd/confirm";

/// The `_meta` key an approver client sets to the approval token of the call it retries
/// (spec/approvals.md, "Approval evidence from an approver client").
inline constexpr std::string_view approval_meta_key = "dev.afd/approval";

/// Whether the caller of one MCP `tools/call` is an approver, from its context once `context_hook`
/// has run. Only `true` makes an approver.
using ApproverPredicate = std::function<bool(const CommandContext& context)>;

/// The `_meta` key the server sets on a resource entry to carry its SHA-256 digest
/// (spec/mcp-resources.md, R6).
inline constexpr std::string_view digest_meta_key = "dev.afd/digest";

/// The MCP Skills extension identifier (spec/mcp-resources.md, S1; SEP-2640).
inline constexpr std::string_view skills_extension_id = "io.modelcontextprotocol/skills";

/// The `_meta` key correlating MCP 2026-07-28 subscription notifications and completion results
/// to the `subscriptions/listen` request `id` (`spec/resource-subscriptions.md`, RS2).
inline constexpr std::string_view subscription_id_meta_key =
    "io.modelcontextprotocol/subscriptionId";

/// Default subscription limits (`spec/resource-subscriptions.md`, RS1 & RS5).
inline constexpr std::int64_t default_max_subscriptions = 256;
inline constexpr std::int64_t default_max_subscriptions_per_principal = 16;
inline constexpr std::int64_t default_max_uris_per_subscription = 64;
inline constexpr std::int64_t default_max_stream_lifetime_ms = 900000;
inline constexpr std::int64_t default_max_pending_events = 64;

/// Why `validate_notification_uri` rejected a URI (`spec/resource-subscriptions.md`, RS4).
enum class NotificationUriRejection { invalid_uri, skill_uri_forbidden };

/// Result of `validate_notification_uri` (`spec/resource-subscriptions.md`, RS4).
struct NotificationUriCheck {
    bool ok = false;
    std::optional<NotificationUriRejection> reason;
};

/// Validates a URI for `notify_resource_updated` (RS4): R2 absolute-URI syntax plus ASCII
/// case-insensitive refusal of the `skill://` scheme.
[[nodiscard]] NotificationUriCheck validate_notification_uri(std::string_view uri);

/// Caller metadata passed to `ResourceSubscriptionConfig::can_subscribe` and in-process audience
/// predicates (`spec/resource-subscriptions.md`, Terms & RS3).
struct ResourceSubscriptionCaller {
    std::optional<PrincipalCredentials> credentials;
    std::optional<Actor> actor;
    /// Validated declared context fields read from `params._meta`, with trusted `context_hook`
    /// values winning over `_meta`.
    Json context_fields = Json::object();
};

/// Issuer-bound principal selector (`spec/resource-subscriptions.md`, RS4; RFC 7519 §4.1.2).
/// `issuer` is required; at least one of `subject` or `client_id` must be non-empty.
struct ResourceAudiencePrincipal {
    std::string issuer;
    std::optional<std::string> subject;
    std::optional<std::string> client_id;

    bool operator==(const ResourceAudiencePrincipal&) const = default;
};

/// Serializable audience filter (`spec/resource-subscriptions.md`, RS4). Fails closed when empty,
/// when unknown keys are present on JSON input, or when any principal or scope entry is invalid.
struct ResourceUpdateAudienceDescriptor {
    std::optional<std::vector<ResourceAudiencePrincipal>> principals;
    std::optional<std::vector<std::string>> scopes;

    bool operator==(const ResourceUpdateAudienceDescriptor&) const = default;
};

/// Strictly parses and validates a JSON `ResourceUpdateAudienceDescriptor` against RS4 fail-closed
/// rules (plain object, only `principals`/`scopes`, non-empty arrays, issuer + subject/clientId,
/// valid M3.2 OAuth scope tokens).
[[nodiscard]] Expected<ResourceUpdateAudienceDescriptor> parse_audience_descriptor(const Json& raw);

/// Validates a typed `ResourceUpdateAudienceDescriptor` against RS4 fail-closed rules. Returns
/// `std::nullopt` when valid, or an error message otherwise.
[[nodiscard]] std::optional<std::string>
validate_audience_descriptor(const ResourceUpdateAudienceDescriptor& descriptor);

/// Evaluates whether verified `credentials` match `descriptor` (RS4). Unauthenticated callers
/// (`std::nullopt`) never match; an invalid descriptor never matches.
[[nodiscard]] bool
matches_audience_descriptor(const ResourceUpdateAudienceDescriptor& descriptor,
                            const std::optional<PrincipalCredentials>& credentials);

/// In-process audience predicate `(const ResourceSubscriptionCaller&) -> bool` (RS4).
using ResourceAudiencePredicate = std::function<bool(const ResourceSubscriptionCaller&)>;

/// Audience selector accepted by `StdioServer::notify_resource_updated` (RS4): either a
/// serializable `ResourceUpdateAudienceDescriptor` or an in-process predicate.
class ResourceAudienceSelector {
public:
    ResourceAudienceSelector(ResourceUpdateAudienceDescriptor descriptor)
        : descriptor_(std::move(descriptor)) {}
    template <class Function>
        requires std::is_constructible_v<ResourceAudiencePredicate, Function> &&
                     (!std::is_same_v<std::remove_cvref_t<Function>, ResourceAudienceSelector>) &&
                     (!std::is_same_v<std::remove_cvref_t<Function>,
                                      ResourceUpdateAudienceDescriptor>)
    ResourceAudienceSelector(Function&& predicate)
        : predicate_(std::forward<Function>(predicate)), is_predicate_(true) {}

    [[nodiscard]] const ResourceUpdateAudienceDescriptor* descriptor() const noexcept {
        return is_predicate_ ? nullptr : &descriptor_;
    }
    [[nodiscard]] const ResourceAudiencePredicate* predicate() const noexcept {
        return is_predicate_ ? &predicate_ : nullptr;
    }

private:
    ResourceUpdateAudienceDescriptor descriptor_;
    ResourceAudiencePredicate predicate_;
    bool is_predicate_ = false;
};

/// Options for `StdioServer::notify_resource_updated` (RS4).
struct ResourceUpdateOptions {
    /// Optional audience filter when a URI's content varies per caller. Omit only for changes
    /// shared by every authorized reader of `uri`.
    std::optional<ResourceAudienceSelector> audience;
};

/// Opt-in MCP resource subscription configuration (`spec/resource-subscriptions.md`, RS1 & RS5).
struct ResourceSubscriptionConfig {
    /// Must be explicitly `true` when configured; leaving
    /// `StdioServerOptions::resource_subscriptions` unset keeps resource subscriptions disabled.
    bool enabled = false;
    /// Optional per-caller URI admission check (RS3). Any exception fails closed and reports to
    /// `StdioServerOptions::on_error` without leaking internal details to the caller.
    std::function<bool(std::string_view uri, const ResourceSubscriptionCaller& caller)>
        can_subscribe;
    /// Maximum concurrent open subscription slots on this server (default: 256, >= 1).
    std::int64_t max_subscriptions = default_max_subscriptions;
    /// Maximum concurrent open HTTP subscription slots per principal (default: 16, >= 1;
    /// validated at construction for RS1/RS5 parity).
    std::int64_t max_subscriptions_per_principal = default_max_subscriptions_per_principal;
    /// Maximum URIs accepted in one `subscriptions/listen` request before deduplication
    /// (default: 64, >= 1).
    std::int64_t max_uris_per_subscription = default_max_uris_per_subscription;
    /// Maximum lifetime of one HTTP `subscriptions/listen` stream in ms (default: 900000, >= 1;
    /// validated at construction for RS1/RS5 parity).
    std::int64_t max_stream_lifetime_ms = default_max_stream_lifetime_ms;
    /// Maximum pending notifications buffered per open stream before closing a slow reader
    /// (default: 64, >= 1).
    std::int64_t max_pending_events = default_max_pending_events;
};

/// Parses and validates a JSON resource subscription configuration object against RS1/RS5 rules
/// (`enabled: true` and positive finite integer bounds; errors name the failing field).
[[nodiscard]] Expected<ResourceSubscriptionConfig>
parse_resource_subscription_config(const Json& raw);

/// One entry of `resources/list` (spec/mcp-resources.md, R2).
struct ResourceEntry {
    /// Required absolute RFC 3986 URI (scheme, no whitespace or control characters).
    std::string uri;
    /// Required non-empty display name.
    std::string name;
    std::optional<std::string> title;
    std::optional<std::string> description;
    std::optional<std::string> mime_type;
    /// Raw byte length; required when content bytes are supplied up front.
    std::optional<std::uint64_t> size;
    /// Optional MCP `icons` array, passed through unchanged.
    std::optional<Json> icons;
    /// Optional MCP `annotations` object, passed through unchanged.
    std::optional<Json> annotations;
    /// Optional extra `_meta` entries (T2 key rule; `ui` is not allowed on resource entries).
    std::optional<Json> meta;
};

/// One item of `resources/templates/list` (spec/mcp-resources.md, R5): the form of URIs a
/// `ResourceProvider` reads without listing each one.
struct ResourceTemplate {
    /// Required RFC 6570 URI template starting with a literal scheme, unique among templates.
    std::string uri_template;
    /// Required non-empty display name.
    std::string name;
    std::optional<std::string> title;
    std::optional<std::string> description;
    /// Optional MIME type, set only when every URI of this form has that type. A `ui://` template
    /// must use `text/html;profile=mcp-app`.
    std::optional<std::string> mime_type;
    /// Optional MCP `icons` array, passed through unchanged.
    std::optional<Json> icons;
    /// Optional MCP `annotations` object, passed through unchanged.
    std::optional<Json> annotations;
    /// Optional extra `_meta` entries (T2 key rule; `ui` is not allowed on resource templates).
    std::optional<Json> meta;
};

/// Content returned by a `ResourceProvider::read` callback (spec/mcp-resources.md, R4).
struct ResourceContents {
    /// Raw bytes; emitted as `text` if valid UTF-8, otherwise padded RFC 4648 base64 `blob`.
    std::string bytes;
    /// Optional fallback MIME type (used when the listed entry omits `mime_type`).
    std::optional<std::string> mime_type;
    /// Optional `_meta` on the read content item (T2 key rule; `ui` is allowed here).
    std::optional<Json> meta;
};

/// A static resource with its content bytes supplied up front (`size` and `dev.afd/digest` are
/// computed automatically and checked at startup).
struct StaticResource {
    ResourceEntry entry;
    std::string bytes;
    /// Optional `_meta` on the `resources/read` content item (`ui` is allowed here).
    std::optional<Json> content_meta;
};

/// Resource provider for `StdioServerOptions::resources` (spec/mcp-resources.md, R1-R6).
struct ResourceProvider {
    /// Static resources whose bytes are known up front.
    std::vector<StaticResource> static_resources;
    /// Optional dynamic listing callback; validated at startup and on every `resources/list`.
    std::function<Expected<std::vector<ResourceEntry>>()> list;
    /// Optional dynamic read callback; returns `std::nullopt` when the URI is not found.
    std::function<Expected<std::optional<ResourceContents>>(std::string_view uri)> read;
    /// Fixed RFC 6570 resource templates answered by `resources/templates/list` (R5).
    std::vector<ResourceTemplate> templates;
};

/// One file inside a skill (spec/mcp-resources.md, S2).
struct SkillFile {
    /// Relative `/`-separated UTF-8 path (for example `"SKILL.md"`, `"references/STYLE.md"`).
    std::string path;
    /// Raw file bytes.
    std::string bytes;
};

/// One Agent Skill in a `SkillCatalog` (spec/mcp-resources.md, S2).
struct Skill {
    /// `/`-separated skill path whose last segment equals frontmatter `name`.
    std::string path;
    /// The skill's files (must include `"SKILL.md"`).
    std::vector<SkillFile> files;
};

/// Loads a skill from a directory on disk (spec/mcp-resources.md, S2): refuses symbolic links
/// that leave the skill directory, non-regular files, and enforces the 512-file and 16 MiB caps.
Expected<Skill> skill_from_directory(std::string_view skill_path, std::string_view directory);

/// An ordered, fixed catalog of Agent Skills (spec/mcp-resources.md, S1-S7).
struct SkillCatalog {
    std::vector<Skill> skills;
    /// Enable `resources/directory/read` and advertise `directoryRead: true` (S6). Off by default.
    bool directory_read = false;
};

/// The request a context is built for, as `StdioServerOptions::context_hook` sees it (`tools/call`,
/// `tools/list` with `is_command_listed`,
/// and `subscriptions/listen` / `resources/subscribe` when `resource_subscriptions` is enabled).
struct RequestInfo {
    /// The negotiated (2025) or requested (2026-07-28) protocol version.
    std::string protocol_version;
    /// Whether the request is a 2026-07-28 one.
    bool modern = false;
    /// The client's declared capabilities: from `initialize`, or the request's `_meta`.
    Json client_capabilities = Json::object();
    /// The active context, when the server configures contexts.
    std::optional<std::string> active_context;
    /// The request's `_meta`, or an empty object.
    Json meta = Json::object();
};

/// Options for `StdioServer::create`.
struct StdioServerOptions {
    std::string name = "afd-server";
    std::string version = "0.0.0";
    /// The `instructions` of `server/discover`. Default: a sentence saying the server is an AFD
    /// server whose tools return CommandResults.
    std::optional<std::string> instructions;
    /// Lines longer than this are rejected, bounding memory for a hostile client.
    std::size_t max_line_bytes = std::size_t{1} << 20;
    ConfirmationMode confirmations = ConfirmationMode::off;
    /// How `tools/list` presents the commands. Default: `individual`, as in every language.
    ToolStrategy tool_strategy = ToolStrategy::individual;
    /// Under `hybrid`, and only then: the commands listed as their own tools after the
    /// meta-tools and context tools, in this order. At most `max_first_class_tools`, each a
    /// registered command exposed to MCP, listed once, and neither a meta-tool nor a context
    /// tool; a bootstrap command may be one. `create` fails otherwise, naming the entry.
    std::optional<std::vector<std::string>> first_class_tools;
    /// The grouped tool of each command under `grouped`. Default: its `category`, else the first
    /// kebab-case segment of its name, else `general`.
    GroupBy group_by;
    /// The contexts the server serves (contexts.hpp). Register their commands first with
    /// `afd::register_context_commands(registry, contexts)`; `create` fails when they are
    /// missing. Empty (the default): no contexts.
    std::vector<ContextConfig> contexts;
    /// The `ttlMs` of `tools/list` and `server/discover` on 2026-07-28. Default: 300000, or 0
    /// with contexts under `individual` or `grouped`, whose lists vary by
    /// `_meta["dev.afd/context"]`, which clients leave out of their cache key.
    std::optional<std::int64_t> tools_list_ttl_ms;
    /// Advertise the CommandResult envelope (`command_result_output_schema`) as the top-level
    /// `outputSchema` of each tool whose command has an `output_schema`. Clients validate
    /// `structuredContent` against it, so a handler whose `data` does not match fails on the
    /// client. `_meta.outputSchema` and `structuredContent` are sent either way.
    bool advertise_output_schema = true;
    /// The HMAC key of `requestState`, at least 32 bytes. Default (empty): 32 random bytes for
    /// this server, so a state works only on the process that issued it.
    std::string state_secret;
    /// Expires `requestState` and times answers. Default: a `SystemClock`.
    std::shared_ptr<const Clock> clock;
    /// How long `serve` waits for a 2025 client to answer a question it asked in band, in
    /// milliseconds. The call then fails as unanswered, so one unanswered form cannot hold up the
    /// connection for good. Default: 10 minutes, as long as an answer counts.
    std::int64_t elicitation_timeout_ms = 600000;
    /// Called for every `tools/call` and filtered `tools/list` — and for `subscriptions/listen` and
    /// `resources/subscribe` when `resource_subscriptions` is enabled — after the server filled the
    /// context (`surface` MCP, an `agent` actor, and for `tools/call` a trace id and cancellation),
    /// to add what the host knows, such as the actor's id, verified credentials, or trusted
    /// context-field values. Never set `approval` here from anything the request carries.
    std::function<void(CommandContext& context, const RequestInfo& request)> context_hook;
    /// Called if `serve` stops before `in` reaches EOF (for example, when writing to `out`
    /// fails), so a host using a blocking input stream can close or unblock `in` before the
    /// reader thread is joined.
    std::function<void()> on_shutdown;
    /// Optional resource provider (spec/mcp-resources.md, R1-R6). When set (or when `skills` is
    /// set), the server declares `resources` and serves `resources/*`.
    std::optional<ResourceProvider> resources;
    /// Optional Agent Skills catalog (spec/mcp-resources.md, S1-S7). When set, the server
    /// declares `resources` and `extensions["io.modelcontextprotocol/skills"]`, validates every
    /// skill at startup, and serves `skills/list`, `skills/get`, skill files as resources, and
    /// (when `directory_read` is true) `resources/directory/read`.
    std::optional<SkillCatalog> skills;
    /// Default per-command deadline in milliseconds (`spec/execution-controls.md`,
    /// `defaultTimeoutMs`). Applied when `context_hook` leaves `CommandContext::timeout_ms` unset,
    /// without mutating `CommandContext::timeout_ms` or journal context digests. Set to
    /// `std::nullopt` or `0` to disable the default deadline. Negative or non-finite values fail
    /// `StdioServer::create`.
    std::optional<double> default_timeout_ms = default_command_timeout_ms;
    /// Which MCP callers are approvers (`spec/approvals.md`, "Approval evidence from an approver
    /// client"). For an approver, a held call carries `details.approvalToken` and never triggers a
    /// form elicitation, and `_meta["dev.afd/approval"]` carries its token back on single-command
    /// MCP 2026-07-28 calls, bound to the call's principal binding (M8).
    ApproverPredicate approver;
    /// Optional opt-in resource subscription configuration (`spec/resource-subscriptions.md`,
    /// RS1-RS5). Requires `resources` to be set (`StdioServer::create` fails otherwise, including
    /// for skills-only servers). Off by default.
    std::optional<ResourceSubscriptionConfig> resource_subscriptions;
    /// Receives internal hook errors (such as exceptions thrown by `can_subscribe`,
    /// `context_hook`, or audience predicates) without leaking details to the MCP caller.
    std::function<void(std::string_view message)> on_error;
    /// Ask afresh on each listing, after context_hook. False or an exception omits the
    /// command. Modern tools/list is then private with zero TTL. Enforce access separately:
    /// the predicate never gates execution. Parallel batch steps may call it concurrently.
    IsCommandListed is_command_listed;
};

/// Sends a request (`{"method", "params"}`) to the client and returns its `result`, or
/// `std::nullopt` when the client answered with an error, went away or the call was cancelled.
/// `StdioServer::serve` supplies one for 2025 connections.
using ClientRequester = std::function<std::optional<Json>(const Json& request)>;

/// The server for one stdio connection. Not thread-safe: `serve` handles one message at a time.
class StdioServer {
public:
    /// Fails when `state_secret` is set but shorter than 32 bytes, when `contexts` are set but
    /// their commands are not registered and exposed to MCP, when `tools_list_ttl_ms` is
    /// negative, or when `first_class_tools` does not suit `tool_strategy` (see that option).
    /// `registry` must outlive the server, and the commands it serves as first-class tools must
    /// stay registered and exposed.
    static Expected<std::unique_ptr<StdioServer>> create(const CommandRegistry& registry,
                                                         StdioServerOptions options = {});

    ~StdioServer();
    StdioServer(const StdioServer&) = delete;
    StdioServer& operator=(const StdioServer&) = delete;

    /// Handles one JSON-RPC message (one line) and returns the response line, or `std::nullopt`
    /// for a notification or a response. On a 2025 connection, `ask` (when given) carries
    /// elicitations to the client; without it the call is handled as for a client that cannot
    /// elicit. `cancellation` becomes the call's `CommandContext::cancellation`. Resource
    /// subscriptions (`subscriptions/listen`, `resources/subscribe`) require a live transport
    /// (`StdioServer::serve`) to deliver updates and completion results; standalone calls without
    /// `serve` answer `-32603`.
    std::optional<std::string> handle_message(std::string_view line,
                                              const ClientRequester& ask = {},
                                              const CancellationToken& cancellation = {});

    /// Reads messages from `in` until EOF and writes one line per response to `out`. A reader
    /// thread watches for `notifications/cancelled` and elicitation responses while a call runs.
    void serve(std::istream& in, std::ostream& out);

    /// The tools `tools/list` returns with no active context, using empty request metadata.
    [[nodiscard]] Json tools() const;

    /// Publishes a resource update notification (`spec/resource-subscriptions.md`, RS4) to every
    /// matching active subscriber on this server. Fails fast synchronously (returning an error
    /// message and emitting nothing) if `uri` fails R2 validation, uses the `skill://` scheme
    /// (ASCII case-insensitively), or `options.audience` carries an invalid descriptor or empty
    /// predicate. A safe no-op (`std::nullopt`) when valid and no active subscriber matches.
    /// Thread-safe: may be called from a command handler or another thread while `serve` runs.
    [[nodiscard]] std::optional<std::string>
    notify_resource_updated(std::string_view uri, const ResourceUpdateOptions& options = {});

    /// Gracefully completes every open modern `subscriptions/listen` stream with
    /// `SubscriptionsListenResult` (`resultType: "complete"`) while the transport is writable and
    /// releases all active modern and legacy subscription slots immediately (RS2 orderly shutdown).
    /// Thread-safe.
    void close_subscriptions();

    /// Number of currently occupied subscription slots (1 per open modern `subscriptions/listen`
    /// stream plus 1 per distinct subscribed URI on legacy stdio). Thread-safe.
    [[nodiscard]] std::size_t active_subscription_count() const;

private:
    struct State;
    explicit StdioServer(std::unique_ptr<State> state);
    std::unique_ptr<State> state_;
};

} // namespace mcp
} // namespace v0_3
} // namespace afd
