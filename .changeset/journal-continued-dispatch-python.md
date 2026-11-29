---
"afd-python": minor
---

### Added

- **`afd.core.continued_dispatch()`**: an engine of its own that serves an AFD call by running it again in its own chain wraps that run in it, and the `open_dispatch` it makes counts as the AFD call for the journal (#3095). A redacting journal in that engine's chain then leaves AFD's entry for the same call whole instead of marking it `truncated`. Only the first dispatch opened inside it continues the call, and only when it declares the same `secret`; a copy of the context taken in the block cannot continue it again, and one that dispatch runs in turn is nested and stays off its tape. Outside an AFD handler it does nothing.

### Fixed

- **A secret call started on a thread without context variables no longer puts its values on a recorded parent's tape** (#3096). Such a step names no parent, so a worker the parent started earlier read for it through the parent's recorder. An off-tape step started there, while other steps run on the context, now counts as nested in each of them: a read in their dispatches while it runs reaches no tape and marks their recordings `truncated`, a concurrent sibling's included. A secret call that a bare thread hands back to its parent's own loop, with no context variables, is not yet told apart from a sibling there (#3171).
