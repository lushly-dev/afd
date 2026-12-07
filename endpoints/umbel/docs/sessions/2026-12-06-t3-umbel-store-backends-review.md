# Architecture review: the two store backends

- Date: 2026-12-06
- Area: phase 6, backends
- Pull request: [#4515](https://github.com/lushly-dev/afd/pull/4515), on `t3/umbel-store-backends-review`

The owner asked whether the store layer should be rebuilt as thin backends under shared logic, or
adjusted, or left. The answer is in the [review](../review-store-backends-2026-12-06.md): do not
rebuild, take a bounded set of adjustments, and guard against new drift. It is a review and decides
nothing.

## What was done

- Counted the store crates at `144d62267` (non-blank lines from `git ls-files`), and ran the bloat
  sweep's check over `store-embedded/` and `store-postgres/`.
- Four read-only passes, one per domain (memory; documents, records, lanes, graph and index; host
  state; archives, moves and administration), each by an Opus 5.5 reader at high effort, classified
  what each backend's lines are for and listed where the backends answer differently.
- Read four of the 26 reported differences again by hand; all four hold. The review's two
  reviewers read six more: five hold and one was restated. The other 16 are as reported.
- For the section on keeping the backends in step, scanned `store/src` for trait methods with a
  default body (24 of 164) and searched each backend for its overrides. That found a difference
  the four passes had not: PostgreSQL leaves `StoreAdmin::memory_change_traces` at `Unsupported`,
  and `store-check`'s memory journal check does not run there.
- Two independent reviews of the document (Opus 5.5 and Gemini 4 Neon, both at high effort) found
  four blockers and its other faults; the pull request's Review section has each.

No Rust was built or run, and no code changed.

## What is left

- The review's ten recommended steps (its section 6) are not issues yet; filing them, and
  recording its rule in the decision log, are the owner's to decide. That is one row in
  [STATUS.md's phase 6 follow-ups](../STATUS.md#follow-ups-phase-6-backends).
- The `memory_change_traces` gap is a second row there.
- The 16 reported differences need a second read before anyone acts on them.
