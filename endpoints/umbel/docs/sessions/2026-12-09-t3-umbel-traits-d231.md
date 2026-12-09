# Suite version 5 does not raise the traits version for D231's type changes

- Date: 2026-12-09
- Area: phase 6, backends
- Pull request: [#4758](https://github.com/lushly-dev/afd/pull/4758), on `t3/umbel-traits-d231`

[D249](../decisions.md) left one question to the owner. [D231](../decisions.md) changed the task trait's types
under number 4, and the note on `TaskStore::keeps_input` in `store/src/state/tasks.rs` and the
[phase 5 specification](../phases/5-auth-hosted/spec.md#amendments-from-d231-asking-a-person-in-a-task) left to
the owner whether the suite version that adds the input cases, which is conformance suite version 5
([#4543](https://github.com/lushly-dev/afd/issues/4543)), raises `STORE_TRAITS_VERSION`. This session, which
recorded D249, recommended not raising it: those changes landed under 4, both backends already compile against
them, and suite version 5 makes every shared deployment certify again anyway. The owner agreed on 2026-12-09.

This session records that as [D250](../decisions.md). D249 now points at it, the follow-up row of 2026-12-03 in
[STATUS.md](../STATUS.md) names both decisions, and the phase 5 specification's sentence says the question is
answered.

**The issue.** #4543 loses `needs:decision` and the owner's assignment, its body states both decisions, and a
comment gives its one remaining reason for being deferred: it is blocked on
[#4539](https://github.com/lushly-dev/afd/issues/4539).

Left for #4543: the note on `TaskStore::keeps_input` in `store/src/state/tasks.rs` still says the question is
the owner's. It is a Rust source file, so that issue corrects it with the removal; its body says so.

Not checked: what a higher number would need from embedded stores and from older space archives. Neither
decision needs it.

Documents only, so nothing was built.
