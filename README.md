# AFD — Agent-First Development

**Give your app an interface made for AI agents.**

[![License: MIT](https://img.shields.io/badge/License-MIT-2563eb?style=flat-square)](LICENSE)
[![Website](https://img.shields.io/badge/Website-afd.dev-f74431?style=flat-square)](https://afd.dev)
[![Sponsor](https://img.shields.io/badge/Sponsor-db2777?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Falkicon)

Your screens show people what they can do, what just happened and what to do next. An agent gets little of that by clicking through them, or from a tool that returns a bare answer. With AFD, each thing your app does is a command that can tell its caller all of it. Your screens, your tests and your command line call the same commands.

**[Try the demo](https://afd.dev/#inversion)** · [Start a project](#quickstart) · [Explore the examples](#examples) · [Read the whitepaper](docs/whitepaper/AFD-Whitepaper.md)

## What an agent gets back

Dana writes to an online shop: "My headphones arrived broken. Can I have a refund?" Dana has bought two pairs. A tool that returns only its best match sends the agent this.

```json
{ "order": { "id": "ord-1042", "item": "Wireless headphones, black", "price": 240, "delivered": "2030-03-04" } }
```

The shop's [`order-find` command](packages/examples/shop/src/commands.ts) returns the same order, how sure it is, why, and what else it could be.

```json
{
  "success": true,
  "data": { "order": { "id": "ord-1042", "item": "Wireless headphones, black", "price": 240, "delivered": "2030-03-04" } },
  "confidence": 0.6,
  "reasoning": "Dana Reed has 2 orders for headphones. This is the latest, delivered on 4 March",
  "alternatives": [
    { "label": "Kids' headphones, blue", "confidence": 0.4, "reason": "Also fits, delivered on 27 February" }
  ]
}
```

<sub>Shortened. The alternative also carries its own order.</sub>

We gave Dana's message to two models that were allowed to make refunds, ten times each way. Given only the answer, Claude Sonnet 5.6 refunded the $240 pair in 10 of 10 runs and Claude Haiku 5.5 in 6 of 10, and no reply mentioned the other pair. Given the whole result, both asked which pair every time. It is one small test, with a message chosen because two orders fit it. [Read how we ran it](packages/examples/shop/measure/README.md).

## Why not just add an MCP server or a CLI?

An agent can get in, but it misses what your screens tell people. MCP gives an agent a list of tools and a way to call them. A command line does much the same for an agent with a terminal. What either one says back is up to you. Here are three refunds at the same shop, with the reply a bare tool would pass on and what the `refund-create` command adds to it.

| The refund | A bare tool says | An AFD command adds |
|---|---|---|
| It's too late | `REFUND_WINDOW_CLOSED`, "Phone case was delivered 54 days ago, and refunds close after 30" | What to do next: "Call credit-create with orderId ord-0990 to offer store credit instead" |
| It's a lot of money | `APPROVAL_REQUIRED`, "refund-create needs approval before it runs" | What it is waiting for: "Refund $900 to Sam Ortiz for Laptop, 14-inch. It is over $300, so a manager has to agree" |
| It goes through | The refund's record | What to watch out for: "It can take 10 working days to reach the card ending 4417". How to take it back: `refund-cancel` |

- **You could add this to your own tools.** MCP lets a tool return fields of your own, and your server can share code with your app. You would still have to decide how your tools say why, how sure they are, what to do next and how to undo it. An AFD command has a place for each, checks its input and can record every run. Your screens read the same fields and put them in their own words.
- **You still get both.** `createMcpServer` makes an MCP server from the commands you expose. The `afd` command line calls the same commands, and so do your screens, your tests and an assistant inside your app.
- **Sometimes a plain MCP server is enough.** If your app has a few simple actions and its replies already explain themselves, use the MCP SDK and stop there.

## When something goes wrong

Your buttons, background jobs and agents call the same commands, so one journal can keep every call that runs: who made it, what they asked for and everything the command said back. The next day, the bank turns Dana's refund back. A request log has this line.

```text
2030-03-07T09:15:02Z ERROR 422 CARD_CLOSED refund-send user=payments
```

The [command journal](spec/journal.md) has this entry.

```json
{
  "timestamp": "2030-03-07T09:15:02.000Z",
  "actor": { "kind": "service", "id": "payments", "label": "Payments" },
  "command": "refund-send",
  "input": { "id": "ref-1" },
  "result": {
    "success": false,
    "error": {
      "code": "CARD_CLOSED",
      "message": "The bank turned back $240 because the card ending 4417 is closed",
      "suggestion": "Call credit-create with orderId ord-1042 to give store credit, or refund-send again once Dana Reed has added another card"
    }
  }
}
```

<sub>Shortened.</sub>

An agent could tell from either that the card was closed. From the request log it could at best guess at another way to pay Dana, and it never knew how much the refund was. From the journal it gave the amount and both ways to put it right, in [20 of 20 runs](packages/examples/shop/measure/README.md#why-didnt-the-refund-arrive).

You add the journal with `createJournalMiddleware`. Pass `recordFailures`, because by default it keeps only the calls that worked. Put it after your approval middleware, and a call that is waiting for approval stays out of it until someone agrees. A call with bad input is never in it. Use `filter` and `redact` to keep private details out. `afd replay` makes the recorded calls again, for real, so point it at a test copy of your app. It lists each result that comes out differently.

## Quickstart

Give your coding agent a small job with a result you can check. Here's one to paste into a new project.

> Build a task list in TypeScript using Agent-First Development. Read https://afd.dev/llms.txt and follow https://github.com/lushly-dev/afd/blob/main/docs/quickstart.md.
>
> Start with a scenario where I create a task and fetch it by the ID I get back. Implement the commands and expose them over MCP. Run the scenario and show me the result. Then try an empty title and a missing ID. Show me what the caller can do next in each case.
>
> Stop there so I can try it from the terminal before we build the UI.

**Prefer to build it yourself?** The [step-by-step guide](docs/quickstart.md) starts in an empty folder. With Node.js 22.12 or later, the packages you need are

```bash
npm install @lushly-dev/afd-server @lushly-dev/afd-cli zod
```

For a reusable project skill, copy the [install command for the published release](https://afd.dev/#start). It installs the [AFD skill](.claude/skills/afd/SKILL.md) into your project. You can also give an agent the [TypeScript](.claude/skills/afd-typescript/SKILL.md) or [Python](.claude/skills/afd-python/SKILL.md) guide directly.

<details>
<summary>Match the skill to this source checkout</summary>

A release can be waiting for publication on `main`. This Bash command checks that the corresponding tag exists before installing. If it hasn't shipped yet, use the [published skill](https://afd.dev/#start).

```bash
skill="lushly-dev/afd/.claude/skills/afd#@lushly-dev/afd-core@3.3.0"
if git ls-remote --exit-code --tags https://github.com/lushly-dev/afd.git "refs/tags/${skill#*#}"; then
  npx degit "$skill" .claude/skills/afd
else
  echo 'No matching tag found. See https://afd.dev/#start for the published skill.'
fi
```

</details>

## What a command can say

A name, a description, an input and a handler are enough to start. Add the rest where a caller would otherwise have to guess.

| Before the call | After the call |
|---|---|
| What it does, with inputs that work (`description`, `examples`) | Why it gave this answer, and where it came from (`reasoning`, `sources`) |
| What it needs, and what it gives back (`input`, `output`) | How sure it is, and what else it could be (`confidence`, `alternatives`) |
| Whether it changes anything, and whether that can be undone (`mutation`, `destructive`, `undoable`) | What to watch out for (`warnings`) |
| Whether a person has to agree first (`approval`) | How far a longer job has got (`plan`) |
| What to call before it (`requires`) | How to take it back (`undoCommand`, `undoArgs`) |
| Whether it is safe to repeat (`idempotency`) | What to do when it fails (`suggestion`, `recovery`) |

Errors matter as much as answers. Ask the [quickstart](docs/quickstart.md) app for a task that no longer exists, and the command returns this.

```json
{
  "success": false,
  "error": {
    "code": "NOT_FOUND",
    "message": "No todo with id \"nope\"",
    "suggestion": "Call todo-create first, then use the id it returns"
  }
}
```

The app can show the suggestion next to the form. A script can branch on `NOT_FOUND`. An agent can take the step, or explain it to you. The developer wrote it once, in the command.

To build this way, start with the job someone wants to do. Give each operation typed inputs, a handler and a [structured result](packages/core/README.md). Check from the command line that the job works, then build the screen on the same commands.

```mermaid
flowchart LR
    UI[App] --> C[Command registry]
    CLI[Terminal] --> C
    Agent[Agent] --> MCP[MCP server] --> C
    Test[Scenario test] --> C
    C --> R[CommandResult]
```

[Command metadata](spec/command-metadata.md) lists every field and where a caller sees it. [A full result](spec/wire/result-success-full.json) and [recovery](spec/recovery.md) show the shapes.

## What you can verify

- **What can the agent see?** Commands opt into MCP. Run `npx afd tools` against your server, then `npx afd validate --surface` to catch ambiguous names, overlapping descriptions and missing schemas.
- **Can it finish a job?** Write a [scenario](packages/testing/README.md) that passes results between steps and checks the outcome. Run it again whenever the commands change.
- **Who gets to decide?** A destructive command can require [approval](spec/approvals.md). A confidence score describes the answer. It never grants permission. You control authentication, authorization and deployment. See the [security policy](SECURITY.md).
- **Will another implementation behave the same way?** The [conformance suite](.github/workflows/conformance.yml) runs shared scenarios against four backends. The [capability matrix](docs/language-parity.md) lists differences and known gaps.

## Choose your language

| Implementation | Package | Latest release | Status | Contract |
|---|---|---|---|---|
| TypeScript | [`@lushly-dev/afd-core`](https://www.npmjs.com/package/@lushly-dev/afd-core) and 8 more `@lushly-dev/*` packages | [![npm](https://img.shields.io/npm/v/@lushly-dev/afd-core?style=flat-square&label=npm)](https://www.npmjs.com/package/@lushly-dev/afd-core) | Stable | [1.0](./spec/CHANGELOG.md) |
| Python | [`afd`](https://pypi.org/project/afd/) | [![PyPI](https://img.shields.io/pypi/v/afd?style=flat-square&label=PyPI)](https://pypi.org/project/afd/) | Beta | [1.0](./spec/CHANGELOG.md) |
| Rust | [`afd`](./packages/rust) crate | [![crates.io](https://img.shields.io/crates/v/afd?style=flat-square&label=crates.io)](https://crates.io/crates/afd) | Preview | [1.0](./spec/CHANGELOG.md) |
| C++ | [`afd-cpp`](./packages/cpp) | [![tag](https://img.shields.io/github/v/tag/lushly-dev/afd?filter=cpp-v*&sort=semver&style=flat-square&label=tag)](https://github.com/lushly-dev/afd/tags) | Preview | [1.0](./spec/CHANGELOG.md) |

The [contract](spec/registry.md) defines the common result format and behavior. Each implementation has its own release cycle and [maturity](#what-each-status-means). The badges show public releases. Code on `main` can be ahead of them.

- **TypeScript** includes the [server](packages/server/README.md), [client](packages/client/README.md), [CLI](packages/cli/README.md) and [testing tools](packages/testing/README.md). See [all nine packages](docs/quickstart.md#packages).
- **Python** provides [one package with optional extras](python/README.md) for servers, clients, CLI and testing.
- **Rust** offers an [in-process registry and optional MCP server](packages/rust/README.md).
- **C++20** supports [embedded use and an opt-in stdio server](packages/cpp/README.md).

## Examples

| Try this | What to look for |
|---|---|
| [Todo](packages/examples/todo/README.md) | Switch between four backends while keeping the same job and tests. |
| [Todo with DirectClient](packages/examples/todo-directclient) | Call commands from an in-app copilot without a network round trip. |
| [Shop](packages/examples/shop) | See what a command tells an agent besides the answer, and what its journal keeps. |
| [Seed library](packages/examples/seed-library) | See how a pending approval becomes a request someone can act on. |
| [Pond](packages/examples/pond) | Rebuild a simulation by replaying a journal of changes. |
| [Chat](packages/examples/chat) | Hand a live conversation over to a WebSocket. |
| [Showcase](packages/examples/showcase) | Try auth, middleware and surface validation. |

## Questions people ask

**Do I need an LLM?** No. A command works from a script, a test or an app with no model present. You can add an agent later.

**Can't an agent already use my app?** Yes, by reading the screen and clicking, and for an app you don't control that may be the only way. In [our test](docs/features/active/controls/measure.md) the same settings job took Claude Sonnet 5.6 a median of 29 seconds through the screen and 11 through commands, and it read about a twelfth as much.

**What about a canvas or a game?** Keep drawing and pointer handling in the UI. Give the underlying operations commands, like moving a layer or exporting a scene. An agent can then check the result without having to hit the right pixel.

**How is AFD built?** Coding agents write much of the code under the maintainer's direction. Independent agent reviews and automated checks run before changes land through a merge queue. There is no routine human review of every pull request. You can [inspect the checks](https://github.com/lushly-dev/afd/actions), [read the release notes](CHANGELOG.md) and [report a vulnerability](SECURITY.md).

## The rest of the repository

The projects here put AFD to work. For example, Loam uses the command registry in the browser. Its UI uses Violet Components, whose stories run in Specimen. You can use the AFD libraries on their own.

| Project | What it does | Status |
|---|---|---|
| [Violet](foundations/violet/README.md) | Design tokens and themes | Preview |
| [Violet Components](foundations/fast-af/README.md) | Web components with records for agents, on FAST-AF, our fork of Microsoft FAST | Preview |
| [Specimen](foundations/specimen/README.md) | Render and inspect components in a real browser | Preview |
| [Umbel](endpoints/umbel/README.md) | Host plugins and expose their capabilities over MCP | Preview |
| [Loam](endpoints/loam/README.md) | Application shell with shared projects, documents and commands | In development |
| [Botcore](endpoints/botcore/README.md) | Shared developer tooling, commands and skills | Beta |
| [Alfred](alfred/README.md) | Repository quality checks | Internal |
| [Health](endpoints/health/README.md) | Repository audits and reporting | Internal |

<details>
<summary>How the projects fit together</summary>

<!-- generated:maturity:map:start -->
```mermaid
graph LR
    subgraph build["Build commands"]
        direction TB
        typescript["TypeScript<br/><em>Stable</em>"]
        python["Python<br/><em>Beta</em>"]
        rust["Rust<br/><em>Preview</em>"]
        cpp["C++<br/><em>Preview</em>"]
    end
    subgraph design["Design for agents"]
        direction TB
        violet["Violet<br/><em>Preview</em>"]
        fastaf["Violet Components<br/><em>Preview</em>"]
        specimen["Specimen<br/><em>Preview</em>"]
    end
    subgraph run["Run and operate"]
        direction TB
        umbel["Umbel<br/><em>Preview</em>"]
        loam["Loam<br/><em>In development</em>"]
        botcore["Botcore<br/><em>Beta</em>"]
    end
    subgraph tools["This repository's tools"]
        direction TB
        alfred["Alfred<br/><em>Internal</em>"]
        health["Health<br/><em>Internal</em>"]
    end
    classDef standalone stroke-dasharray: 5 4
    class violet,fastaf,specimen standalone
```

Each box shows its status. A dashed box's foundation packages depend on nothing in AFD (`pnpm check:boundaries` enforces it), so it can be adopted on its own; its CLI, server and AFD-command packages add AFD on top.
<!-- generated:maturity:map:end -->

</details>

### What each status means

<!-- generated:maturity:ladder:start -->
| Status | What it means |
|--------|---------------|
| **Stable** | Published on the default tag at 1.0 or later, on a final (not release-candidate) AFD contract; breaking changes only in a major version. Now: TypeScript. |
| **Beta** | Published on the registry's default tag; breaking changes only in a major version (below 1.0, the minor is the major). Now: Python, Botcore. |
| **Preview** | Published, on npm only under the `preview` tag (npm's `latest` stays on a `0.0.0` placeholder, so a plain install never gets a preview); may change in any release. Now: Rust, C++, Violet, Violet Components, Specimen, Umbel. |
| **In development** | Built and tested here, not published. Now: Loam. |
| **Internal** | This repository's own tooling, not offered for use elsewhere. Now: Alfred, Health. |
<!-- generated:maturity:ladder:end -->

## Contributing

Start with [repository setup](SETUP.md) and [how to contribute](CONTRIBUTING.md). Agents working in this repository should start with [AGENTS.md](AGENTS.md). You can also browse the [project roadmap](docs/features/README.md), [documentation](docs/README.md) and [code of conduct](CODE_OF_CONDUCT.md).

## Author

**[Jason Falk](https://github.com/Falkicon)** · [Sponsor](https://github.com/sponsors/Falkicon)

Jason co-created [FAST](https://github.com/microsoft/fast), an open-source web component system. AFD grew out of 30 years of building interfaces and a question about the next one. What does a good interface look like for the agent working alongside you?
