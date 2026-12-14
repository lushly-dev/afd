// Private: what the journal middleware and replay keep on `CommandContext::journal`. The
// counterpart of TypeScript's module-private `JOURNAL_REPLAY` symbol: only journal code can make
// one. Not installed.
#pragma once

#include "afd/command.hpp"
#include "afd/runtime.hpp"

#include <functional>
#include <memory>
#include <optional>
#include <string_view>

namespace afd {
inline namespace v0_3 {
namespace detail {

/// The tape a recording clock or random source writes to, which a call that must stay off it
/// marks truncated (spec/journal.md).
class TapeMark {
public:
    virtual ~TapeMark() = default;
    virtual void truncate() = 0;
    /// Counts an off-tape call below this tape's recorder starting (`+1`) or ending (`-1`).
    /// While any runs, a read through the recorder may be one made for that call by work its
    /// recorded call started before it (a worker), so it is not kept and the tape is truncated.
    virtual void off_tape_running(int step) = 0;
};

/// What a journal's recording clock wraps, and its tape: `Clock::journal_tape`. The counterpart
/// of TypeScript's `UNTAPED` and `TAPE` symbols on its recording clock.
struct TapedClock {
    std::shared_ptr<const Clock> inner;
    std::shared_ptr<TapeMark> tape;
    /// The registry's record of the call this layer records (its `ApprovalAdmission`), or null
    /// when the journal could not read one: an off-tape step of that very call leaves the tape
    /// whole (TypeScript's `DISPATCH`). Held, so its address names no later call.
    std::shared_ptr<const void> dispatch;
};

/// What a journal's recording random source wraps, and its tape: `RandomSource::journal_tape`.
struct TapedRandom {
    std::shared_ptr<RandomSource> inner;
    std::shared_ptr<TapeMark> tape;
    /// As `TapedClock::dispatch`.
    std::shared_ptr<const void> dispatch;
};

struct JournalCallState {
    /// The clock under every recording wrapper, so a journal's own timing lands on no tape.
    std::shared_ptr<const Clock> untaped;
    /// The recording clock this state's journal put on the context. A middleware inside it that
    /// swapped in another clock gets no unwrapping.
    std::shared_ptr<const Clock> recording;
    /// Set by `replay_journal`: journal middleware records nothing.
    bool replaying = false;
    /// Restart the replay clock and random source; the first journal middleware calls it and
    /// clears it, so nested calls and inner journals do not rewind again.
    std::function<void()> rewind;
    /// The handler is done: later readings (by outer middleware) are not tape overruns.
    std::function<void()> end;
    /// Set by `replay_entry` when the recorded call had an effective output budget and succeeded
    /// without a B6 report (buffered `execute_stream`, B7), so registry replay preserves that mode.
    bool skip_output_budget_check = false;
};

/// Runs `run` off every recording parent's tape (spec/journal.md): the context's clock and random
/// source are replaced by what every recording layer on them wraps, and each layer's tape is
/// marked truncated. When `dispatch` is set and every layer on both sources records that very
/// call (another journal in its chain), the reads are the call's own and nothing changes.
/// `CommandRegistry::execute` runs a call to a command declaring `secret` through it before its
/// chain, and the journal middleware runs a call it may not record through it (#3233).
/// It runs `run` in a new secret scope on this thread, nested in the current one: a recorder
/// keeps a read only in the scope its call started in or one enclosing it, so a read taken inside
/// the call through any source (a host's own wrapping a recording one) reaches no parent's tape.
/// Work on another thread carries no scope.
CommandResult run_off_tape(CommandContext& context, const std::function<CommandResult()>& run,
                           const void* dispatch = nullptr);

/// The clock under every recording layer on `clock`, leaving each tape alone: what a secret
/// call's deadline reads, so arming and checking it lands on no parent's tape.
std::shared_ptr<const Clock> untaped_clock(std::shared_ptr<const Clock> clock);

/// The wire name of `surface`, as TypeScript's `context.interface` holds it.
inline std::string_view surface_wire_name(Interface surface) noexcept {
    switch (surface) {
    case Interface::palette:
        return "palette";
    case Interface::mcp:
        return "mcp";
    case Interface::agent:
        return "agent";
    case Interface::cli:
        return "cli";
    case Interface::apps:
        return "apps";
    }
    return "agent";
}

/// The surface named `name`, or `std::nullopt` if it names none.
inline std::optional<Interface> parse_surface(std::string_view name) noexcept {
    for (const Interface surface :
         {Interface::palette, Interface::mcp, Interface::agent, Interface::cli, Interface::apps}) {
        if (surface_wire_name(surface) == name) {
            return surface;
        }
    }
    return std::nullopt;
}

} // namespace detail
} // namespace v0_3
} // namespace afd
