---
"@lushly-dev/afd-server": patch
---

The execution engine runs a call to a command declaring `secret` off every recording parent's tape itself, with or without a journal in its own middleware (#3093), as Rust's `CommandRegistry::execute` does. A recording caller that runs a secret command on a server with no journal, on its own context, no longer gets the secret's random values on its tape: that tape is marked `truncated` instead.

Where the runtime has `AsyncLocalStorage`, each off-tape call also opens a secret scope, and a recorder keeps a read only in the scope its call started in. So a secret call's read reaches no parent's tape through a source a host wraps around a recording one, nor one its handler takes after a deadline ended the call. While an off-tape call runs below a recorder, a read through that recorder (work its call started earlier, such as a worker serving the secret call) is not kept either, and the tape is marked `truncated`. A read on a callback that loses the async-local store (a native pool) counts as outside every secret call.

Two redacting journals on one secret call now both keep its reads: the inner journal's off-tape step leaves alone a recorder of that very call (one the engine's own continuation reached), where it used to mark the outer journal's entry `truncated` so it could not replay. A `DirectClient`'s own journal middleware is not in the engine's chain, so for a secret call its entry now has no reads and is marked `truncated`.
