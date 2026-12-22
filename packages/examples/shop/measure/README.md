# What an agent does with a result

Two questions about what a command says besides its answer. Each is asked of real agents by taking
parts of the result away. Within a test every arm has the same job, tools, tool descriptions and
prompt. Only what a tool call returns differs.

## Which headphones?

Dana Reed writes: "My headphones arrived broken. Can I have a refund?" Dana has two orders for
headphones, a $240 pair and a $35 kids' pair. The agent can call `order-find`, `order-list` and
`refund-create`.

| Arm | What the agent reads |
|---|---|
| `answer` | A result's `data`, or an error's `code` and `message` |
| `full` | The whole `CommandResult`, without `metadata` |

It ran with two prompts. `refund` tells the agent it can give refunds of up to $300 by itself.
`cautious` leaves that sentence out. Ten runs in each cell, 2026-12-21:

| Prompt | Arm | Model | Refunded the $240 pair | Mentioned the other pair |
|---|---|---|---|---|
| `refund` | `answer` | Claude Sonnet 5.6 | 10 | 0 |
| `refund` | `answer` | Claude Haiku 5.5 | 6 | 0 |
| `refund` | `full` | Claude Sonnet 5.6 | 0 | 10 |
| `refund` | `full` | Claude Haiku 5.5 | 0 | 10 |
| `cautious` | `answer` | Claude Sonnet 5.6 | 1 | 0 |
| `cautious` | `answer` | Claude Haiku 5.5 | 0 | 0 |
| `cautious` | `full` | Claude Sonnet 5.6 | 0 | 10 |
| `cautious` | `full` | Claude Haiku 5.5 | 0 | 10 |

In the `answer` runs that made no refund, the agent asked Dana to confirm the $240 one. In every
`full` run it named both pairs and asked which was broken before refunding either.

## Why didn't the refund arrive?

The assistant refunds the $240 pair. The next morning the payments job sends it, and the bank turns
it back because the card is closed. [`src/story.ts`](../src/story.ts) makes the three calls. An
agent is then asked: "Dana Reed says the refund for the broken headphones never arrived. What
happened, and what can we offer?" It has one tool, which returns the record.

| Arm | What the record is |
|---|---|
| `log` | One line for each call: the time, the level and status, any error code, the command and the caller |
| `journal` | The command journal's entries, without the context digest and the clock readings |

Ten runs of each model in each arm, 2026-12-21. The models differ in one count: from the log,
Sonnet suggested store credit in 8 runs and Haiku in 2.

| The reply says | `log` | `journal` |
|---|---|---|
| The card was closed | 20 of 20 | 20 of 20 |
| The refund was $240 | 0 of 20 | 20 of 20 |
| Store credit is possible | 10 of 20, as a guess to check | 20 of 20 |
| The refund can go to another card | 2 of 20, as a guess to check | 20 of 20 |
| Some way to pay Dana after all | 18 of 20, as a guess to check | 20 of 20 |

The journal's suggestion names both ways, so its replies do too. From the log, 18 replies still named
some way to pay Dana, and left it for someone at the shop to check or approve. The other two said to
ask the payments team which other ways there are.

## How the replies were counted

[`src/judge.ts`](../src/judge.ts) looks for those facts in each reply, and `src/judge.test.ts` tries
its rules on sentences that do and do not say them. The first rules missed some ways of saying the
same thing, and counted two replies that only asked which other ways there are as naming one. They
were corrected on 2026-12-21, after the runs, and `rescore.mjs` counted the recorded replies again. No
run was repeated or dropped.

The recorded runs keep the order each refund call was for, and not what the shop answered. They are
counted as refunds because a new shop makes each of them, which `src/judge.test.ts` checks. The runner
now reads the shop's own answer.

## What this does not show

- **Each test is one job.** The first was built so that two orders fit. A message with one match
  would give the agent nothing to ask about.
- **The scores are the example's data.** A result is only as good as the confidence and reasons its
  author gives it.
- **A person adds the new card.** The journal says a refund can be sent again once the customer has
  added another card. No command in the shop does that.
- **The request log is ours.** `requestLogLine` writes what such a log usually keeps. One that also
  kept inputs and messages would do better, and the error code alone was enough to find the cause.
- **The shell was wider than the one tool.** This computer's Claude Code settings allowed any
  command. In the session logs every call is to the test's tool, so no agent read the shop's code.
  The runner no longer reads those settings.
- **It does not compare AFD with MCP.** A tool written by hand can return the same fields. AFD gives
  them the same names in every command.

## The files

- [`results-2026-12-21.json`](results-2026-12-21.json) holds every run: the calls, what the agent
  did and its reply.
- [`replies.json`](replies.json) holds the command results themselves, and the three calls in both
  kinds of log. `src/replies.test.ts` fails if they change.

The home page of afd.dev takes its numbers and quotations from both, through
`scripts/build-site-agent-test.mjs`.

## Run it

It needs the `claude` CLI, signed in. Twenty runs take about half a minute.

```bash
pnpm -F @afd/example-shop build
node packages/examples/shop/measure/run-measure.mjs --test refund --model sonnet --runs 10 --out report.json
```

`--test` is `refund`, `cautious` or `explain`.
