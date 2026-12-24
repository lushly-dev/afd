# Hosted engines can ask whose account is calling

- Date: 2026-12-23
- Area: phase 6, hosts
- Pull request: [#5673](https://github.com/lushly-dev/afd/pull/5673), the second part of
  [#5639](https://github.com/lushly-dev/afd/issues/5639)

- **What changed.** A hosted instance whose entry names `account` in `caller_identity` is told the signed-in account
  with each command call, task start and subscription. The relay adds it from the server's own session, by a random ID
  kept in the server's store. An instance that does not ask gets the request it got before.
- **No calling app.** Only the page says which app is asking, and the server cannot check that. The deployment reader
  and the projection check both refuse `calling-app` on a hosted deployment, and the relay has no code that sends it.
- **A page cannot set either value.** The relay refuses a message that names one, on every method, and nothing reaches
  the instance.
- **A record that cannot be read** is `503 MOUNT_ACCOUNT_UNAVAILABLE`, which can be retried. It costs no slot and spends
  no approval.
- **Deleting an account** deletes its IDs with the rest of the person's server records. A call still running then
  leaves none behind: the relay checks that the account exists after it has the ID. Telling the engine to erase what it
  kept is separate work.
- **Checked** by units in `packages/host/src/relay`, the account's deletion in `account-lifecycle.test.ts`, and the
  development profile end to end in `web/test/hosted/relay.test.ts`, which also looks for the IDs in the journal, the
  logs, the served files and the pages.
- **Left.** Telling an engine that its plugin was removed needs its own go-ahead.
