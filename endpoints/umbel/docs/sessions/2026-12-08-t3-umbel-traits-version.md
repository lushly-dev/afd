# The traits version stays when the default bodies go

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4736](https://github.com/lushly-dev/afd/pull/4736), on `t3/umbel-traits-version`

[D245](../decisions.md) removes the trait default bodies that mean "not supported" with conformance suite
version 5 ([#4543](https://github.com/lushly-dev/afd/issues/4543)) and left one question to the owner: whether
that also raises `STORE_TRAITS_VERSION`. This session, which recorded D245, recommended not raising it:
removing the bodies changes no behaviour and no stored format, and the compiler already stops a backend that
leaned on one. The owner agreed on 2026-12-08. This session records that as [D249](../decisions.md), and D245
now points at it. The follow-up row of 2026-12-03 in [STATUS.md](../STATUS.md) names the question below.

**Still open, the owner's.** The review of this change found an older question that the owner was not asked.
[D231](../decisions.md) changed the task trait's types under number 4, and the note on
`TaskStore::keeps_input` in `store/src/state/tasks.rs` and the
[phase 5 specification](../phases/5-auth-hosted/spec.md#amendments-from-d231-asking-a-person-in-a-task) both
leave to the owner whether the suite version that adds the input cases raises the number. That suite version
is version 5 too. D249 names it as not decided.

**The issue.** #4543's body now states what is decided and what is open, and a comment gives its two reasons
for being deferred: it is blocked on [#4539](https://github.com/lushly-dev/afd/issues/4539), and it waits on
the owner for the older question. It keeps `needs:decision` and the owner's assignment. Whoever takes it
corrects the note and the specification's sentence once the owner has answered.

Not checked: what a higher number would need from embedded stores and from older space archives. This
session read where the number is held ([its file of 2026-12-07](2026-12-07-t3-umbel-store-rule.md)) and did
not work that through.

Documents only, so nothing was built.
