# The shop

Refunds in a small online shop, as seven AFD commands. It is the example that
[afd.dev](https://afd.dev/#interface) and the repository's README use to show what a command can
tell an agent besides the answer. It is private to this repository and never published. The orders
and people in it are invented.

## What to look at

- **A command that says how sure it is.** Dana Reed has two orders for headphones. `order-find`
  returns the latest one with its `confidence`, its `reasoning` and the other order in
  `alternatives` ([`src/commands.ts`](src/commands.ts)).
- **Refusals that say what to do next.** A refund that is too late suggests store credit. One whose
  card has closed gives both ways to pay the customer back.
- **A refund that waits for a manager.** `refund-create` declares an `approval` for anything over
  $300, and the approval middleware in [`src/shop.ts`](src/shop.ts) holds it.
- **A journal that keeps the reasons.** The same file adds `createJournalMiddleware` with
  `recordFailures`, because by default a journal keeps only the calls that worked.
- **Four jobs** as scenario files ([`scenarios/`](scenarios)), written before the commands.
- **Tests with real agents** ([`measure/`](measure/README.md)): what two models do with an answer
  and with a whole result, and what they can say from a request log and from the journal.

## Running it

```bash
pnpm -F @afd/example-shop test
pnpm -F @afd/example-shop build
```

The shop runs in process and starts no server. Its clock is fixed at 6 March 2030, so every run gives
the same results.
