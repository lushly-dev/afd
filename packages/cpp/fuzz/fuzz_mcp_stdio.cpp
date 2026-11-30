// Fuzzes StdioServer::handle_message across JSON-RPC framing, tool strategies (grouped and
// individual), meta-tools (afd-call, afd-batch, afd-pipe, afd-discover, afd-detail), context
// switching, confirmations, requestState decoding, approval elicitation, resources, and skills
// (#1767). No input may crash, hang, leak, or trigger UB.
#include "afd/afd.hpp"
#include "afd/mcp_stdio.hpp"

#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {

constexpr std::size_t kMaxInputBytes = 65536;
constexpr std::size_t kMaxLines = 32;

[[noreturn]] void fail_fixture(const char* step, std::string_view detail) {
    std::fprintf(stderr, "afd_fuzz_mcp_stdio fixture error (%s): %.*s\n", step,
                 static_cast<int>(detail.size()), detail.data());
    std::abort();
}

void require_fixture(const std::optional<std::string>& error, const char* step) {
    if (error) {
        fail_fixture(step, *error);
    }
}

template <typename T>
void require_fixture(const afd::Expected<T>& result, const char* step) {
    if (!result) {
        fail_fixture(step, result.error());
    }
}

const afd::CommandRegistry& fuzz_registry() {
    static const auto registry = [] {
        auto clock = afd::fixed_clock(1700000000000LL);
        auto rng = std::make_shared<afd::SeededRandom>("fuzz-mcp-stdio");
        afd::CommandRegistryOptions options;
        options.clock = clock;
        options.random = rng;
        options.random_bytes = [](std::uint8_t* out, std::size_t size) {
            for (std::size_t i = 0; i < size; ++i) {
                out[i] = static_cast<std::uint8_t>((i * 37U + 13U) & 0xFFU);
            }
            return true;
        };
        auto approval = afd::create_approval_middleware(
            {.secrets = {"fuzz-approval-secret-must-be-at-least-32-bytes!"},
             .clock = clock,
             .random_bytes =
                 [](std::uint8_t* out, std::size_t size) {
                     for (std::size_t i = 0; i < size; ++i) {
                         out[i] = static_cast<std::uint8_t>((i * 53U + 7U) & 0xFFU);
                     }
                 },
             .relay = afd::ApprovalRelay::mcp_elicitation});
        require_fixture(approval, "create_approval_middleware");
        options.middleware.push_back(std::move(*approval));

        auto reg = std::make_unique<afd::CommandRegistry>(std::move(options));
        require_fixture(
            reg->register_command({
                .name = "item-list",
                .description = "List items",
                .category = "item",
                .input_schema = afd::Json{{"type", "object"},
                                          {"properties", {{"limit", {{"type", "integer"}}}}}},
                .output_schema =
                    afd::Json{{"type", "object"}, {"properties", {{"items", {{"type", "array"}}}}}},
                .handler =
                    [](const afd::Json&, afd::CommandContext&) {
                        return afd::success({{"items", afd::Json::array()}});
                    },
                .contexts = {"reading", "editing"},
                .mutation = false,
                .expose = {.mcp = true},
            }),
            "register item-list");
        require_fixture(
            reg->register_command({
                .name = "item-add",
                .description = "Add an item",
                .category = "item",
                .input_schema = afd::Json{{"type", "object"},
                                          {"properties", {{"title", {{"type", "string"}}}}},
                                          {"required", afd::Json::array({"title"})}},
                .handler =
                    [](const afd::Json& input, afd::CommandContext&) {
                        const auto it = input.find("title");
                        return afd::success({{"title", it != input.end() ? *it : afd::Json("")}});
                    },
                .contexts = {"editing"},
                .mutation = true,
                .expose = {.mcp = true},
            }),
            "register item-add");
        require_fixture(
            reg->register_command({
                .name = "item-delete",
                .description = "Delete an item",
                .category = "item",
                .input_schema = afd::Json{{"type", "object"},
                                          {"properties", {{"id", {{"type", "string"}}}}},
                                          {"required", afd::Json::array({"id"})}},
                .handler =
                    [](const afd::Json& input, afd::CommandContext&) {
                        const auto it = input.find("id");
                        return afd::success({{"deleted", it != input.end() ? *it : afd::Json("")}});
                    },
                .contexts = {"editing"},
                .mutation = true,
                .destructive = true,
                .confirm_prompt = "Delete this item?",
                .expose = {.mcp = true},
            }),
            "register item-delete");
        require_fixture(
            reg->register_command({
                .name = "item-clear",
                .description = "Clear all items",
                .category = "item",
                .input_schema = afd::Json{{"type", "object"}},
                .handler = [](const afd::Json&,
                              afd::CommandContext&) { return afd::success({{"cleared", true}}); },
                .contexts = {"editing"},
                .mutation = true,
                .destructive = true,
                .expose = {.mcp = true},
                .approval = afd::ApprovalDecision::required,
            }),
            "register item-clear");
        require_fixture(afd::register_context_commands(
                            *reg, {{.name = "reading", .description = "Read-only context"},
                                   {.name = "editing", .description = "Editing context"}}),
                        "register_context_commands");
        require_fixture(afd::register_bootstrap_commands(*reg), "register_bootstrap_commands");
        return reg;
    }();
    return *registry;
}

std::vector<afd::ContextConfig> fuzz_contexts() {
    return {{.name = "reading", .description = "Read-only context"},
            {.name = "editing", .description = "Editing context"}};
}

} // namespace

extern "C" int LLVMFuzzerTestOneInput(const std::uint8_t* data, std::size_t size) {
    if (size == 0 || size > kMaxInputBytes) {
        return 0;
    }
    const bool individual = (data[0] & 1U) != 0U;
    const std::string_view payload(reinterpret_cast<const char*>(data + 1), size - 1);

    afd::mcp::StdioServerOptions options;
    options.name = "fuzz-server";
    options.version = "0.3.0";
    options.confirmations = afd::mcp::ConfirmationMode::enforce;
    options.tool_strategy =
        individual ? afd::mcp::ToolStrategy::individual : afd::mcp::ToolStrategy::grouped;
    options.contexts = fuzz_contexts();
    options.state_secret = "fuzz-state-secret-at-least-32-bytes-long!!";
    options.clock = afd::fixed_clock(1700000000000LL);
    options.default_timeout_ms = std::nullopt;
    options.resources = afd::mcp::ResourceProvider{
        .static_resources = {
            {.entry = {.uri = "note://welcome", .name = "welcome", .mime_type = "text/plain"},
             .bytes = "hello"}}};
    options.skills = afd::mcp::SkillCatalog{
        .skills = {{.path = "demo",
                    .files = {{.path = "SKILL.md",
                               .bytes = "---\nname: demo\ndescription: Demo skill\n---\nBody\n"}}}},
        .directory_read = true};

    auto server = afd::mcp::StdioServer::create(fuzz_registry(), std::move(options));
    if (!server) {
        fail_fixture("StdioServer::create", server.error());
    }

    std::size_t pos = 0;
    std::size_t lines = 0;
    while (pos < payload.size() && lines < kMaxLines) {
        const std::size_t end = payload.find('\n', pos);
        const std::string_view line =
            end == std::string_view::npos ? payload.substr(pos) : payload.substr(pos, end - pos);
        if (!line.empty()) {
            (void)(*server)->handle_message(line);
        }
        ++lines;
        if (end == std::string_view::npos) {
            break;
        }
        pos = end + 1;
    }
    return 0;
}
