# Desktop: events with no message, and a crashed engine's leftover children

- Date: 2026-12-26
- Area: phase 5, bus, copilot and mounted servers
- Pull request: on `t3/ready-lushly-dev-afd-5929`, for [#5929](https://github.com/lushly-dev/afd/issues/5929)

- **Events with no message:** an event whose `data:` is empty or plain text failed a mounted call and
  ended a live subscription. `event_data` in `mounts.rs` now skips data that does not start as a JSON
  object or array, for calls and subscriptions, over plain and verified HTTP. Data that starts as one
  and does not parse still fails.
- **A crashed engine's children (Unix):** a child that kept the engine's stderr open stopped
  `engine-run` from restarting the engine or stopping. When the engine exits, on its own or on a stop,
  the supervisor kills what is left of the engine's process group before it waits on stderr. It
  signals the group before it reaps the engine, so the group's id cannot have been reused.
- **Left:** a child that moves to a process group of its own and keeps the engine's stderr still holds
  the supervisor until it exits, since the supervisor signals no other group. Windows closes its job
  object as before.

Verified on 2026-12-26 on Linux: the new and extended Rust tests failed before the fix and pass after it.
