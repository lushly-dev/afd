# Umbel ideas: stopped, refused and repeated reviews leave nothing behind

- Date: 2026-12-28
- Area: the `ideas` plugin
- Pull request: on `t3/ready-lushly-dev-afd-6260` (Closes [#6260](https://github.com/lushly-dev/afd/issues/6260))

Three faults in `plugins/ideas/src/review`, each confirmed on `main` by a failing test first:

1. **A rewording** is written `withdrawn`, decided, then made `held`. When it is pulled out or
   skipped before its decision, `Step::discard` keeps its wording withdrawn and moves the idea's
   `wordings` past it, so the idea shows one held wording and the next rewording has a free
   number. It also covers a wording an earlier version left `held` on a proposal still staged,
   and a rewording applied again by an undo of an undo.
2. **A refused group** (`NotGranted`, nothing applied) gives back every proposal whose decision
   never started, of any kind and in every batch, and removes its `reviewProgress` entries.
3. **A closed review** opens again only when the call adds a proposal.

No stored field was added or changed. An idea whose left-out rewording was already marked
`pulled` by an earlier version is not repaired: its extra wording still reads `held`.
