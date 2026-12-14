---
"afd-cpp": minor
---

### Fixed

- **A secret call stays off a recording caller's tape on a registry with no journal** ([#3233](https://github.com/lushly-dev/afd/issues/3233), parity with TypeScript's [#3093](https://github.com/lushly-dev/afd/issues/3093)): `CommandRegistry::execute` now runs a call to a command declaring `CommandDefinition::secret` off every recording parent's tape before its middleware chain, with or without a journal in it (`spec/journal.md`). Before, only the journal middleware did, so a recording caller that ran a secret command on another registry, or through a `DirectClient`'s own journal, passing its context, got the secret's random values on its tape. Each parent's tape is marked `truncated` instead. A journal recording the same dispatch is left whole, so two redacting journals in one chain both keep a secret call's reads.
- **A parent's tape refuses a secret call's reads through any source** (`spec/journal.md`): the call runs in a secret scope on its thread, and a recorder keeps only reads taken in its own call's scope or one enclosing it, so a read through a host's own clock or random source wrapping a recording one reaches no parent's tape. While a secret call runs, a read from another thread (a worker the parent started) through a recorder on the context the call was given is not kept either, and that tape is marked `truncated`; as in TypeScript, a recorder hidden behind a host's wrapper on both sources is not counted, so such a worker's read can still reach it. A secret call's deadline reads the clock under any recording layer on its context, so arming and checking it lands on no tape unless a host's wrapper hides that layer. Work a handler starts on a thread of its own carries no scope, as in Rust.

### Added

- **`journal` profile 1.0:** with `single.journal-secret` now `yes`, `afd::cpp_supported_profiles` lists `{"journal", "1.0"}`, so `afd::mcp::StdioServer` advertises `journal` in `_meta["dev.afd/contract"]` when the registry holds a journal middleware.
