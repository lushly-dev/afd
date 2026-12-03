# An actor for each inbound client

- Date: 2026-12-03
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#3985](https://github.com/lushly-dev/afd/pull/3985), on `lush/loam-inbound-client-actor-3574`

[#3574](https://github.com/lushly-dev/afd/issues/3574), under
[#3396](https://github.com/lushly-dev/afd/issues/3396). Every program on the desktop's inbound endpoint
was the actor `loam-inbound`, so one program's five pending confirmations, or a decline, held up the
others, and the journal could not tell them apart. The owner chose names over issued identities (D186):
a client that names itself in `initialize` is now `loam-inbound-<name>`.

- **Rust host** (`inbound.rs`): makes the name from `clientInfo.name`, answers it as `Mcp-Session-Id`,
  checks the header on later messages (`404` for one it could not have issued) and gives the page the
  name beside the message. It stores no sessions.
- **Stdio bridge** (`bridge.rs`): keeps the session `initialize` answered and sends it with each later
  line.
- **Page and kernel** (`web/src/inbound.ts`, `kernel/src/inbound`): the dispatcher checks the name again
  and calls the kernel's agent interface as that actor, the meta-tools' inner calls included.
- **Confirmations** (`kernel/src/late`): the actor alone was not enough, because on the desktop every
  agent but the copilot shared the bucket `agents:<person>`. A named client's confirmations have a bucket
  of their own. Notifications' push rate keeps the shared one.

What is left: names are self-declared, so two copies of one tool share an actor, and a program that
holds the token can use another's name ([10.8](../phases/6-hosts/spec.md#108-inbound-mcp-and-the-cli-d130-d136-proposed-2026-11-16)).
