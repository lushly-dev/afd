# AFD — Agent-First Development

**Build software that people and agents can use together.**

[![License: MIT](https://img.shields.io/badge/License-MIT-2563eb?style=flat-square)](LICENSE)
[![Website](https://img.shields.io/badge/Website-afd.dev-f74431?style=flat-square)](https://afd.dev)
[![Sponsor](https://img.shields.io/badge/Sponsor-db2777?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Falkicon)

You check off a task on a launch board. A teammate types `afd call todo-list` in a terminal. You ask an agent to finish the remaining high-priority tasks. All three of you are working on the same list. Who taught the agent where the checkboxes are?

Nobody. It called the same commands the board uses.

**[Try it on afd.dev](https://afd.dev/#inversion)** · [Start a project](#quickstart) · [Explore the examples](#examples) · [Read the whitepaper](docs/whitepaper/AFD-Whitepaper.md)

In the demo, add a task, switch to the board, then open the agent tab. Watch the command log as the scripted agent works. Everything runs in your tab.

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

## Commands are the product

Most apps already know what to do when something goes wrong. That knowledge often lives in a dialog box or a bit of text under a form field. What does an agent see?

Try asking for a task that no longer exists. In the [quickstart](docs/quickstart.md), the command returns this error.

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

The app can show the suggestion next to the form. A script can branch on `NOT_FOUND`. An agent can explain the missing step to you. The developer made that decision once, in the command.

That's the design principle behind AFD. **Start with the job someone wants to do.** Give each operation typed inputs, a handler and a [structured result](packages/core/README.md). Prove the job works from the command line. Then design the interface that makes it a pleasure to use.

```mermaid
flowchart LR
    UI[App] --> C[Command registry]
    CLI[Terminal] --> C
    Agent[Agent] --> MCP[MCP server] --> C
    Test[Scenario test] --> C
    C --> R[CommandResult]
```

A result can include reasoning, warnings, sources and alternatives. Each [alternative](spec/wire/result-success-full.json) carries its own data and a reason. A command can also tell the caller how to [recover from failure](spec/recovery.md).

## What you can verify

- **What can the agent see?** Commands opt into MCP. Run `npx afd tools` against your server, then `npx afd validate --surface` to catch ambiguous names, overlapping descriptions and missing schemas.
- **Can it finish a job?** Write a [scenario](packages/testing/README.md) that passes results between steps and checks the outcome. Run it again whenever the commands change.
- **Who gets to decide?** A destructive command can require [approval](spec/approvals.md). A confidence score describes the answer. It never grants permission. You control authentication, authorization and deployment. See the [security policy](SECURITY.md).
- **Will another implementation behave the same way?** The [conformance suite](.github/workflows/conformance.yml) runs shared scenarios against four backends. The [capability matrix](docs/language-parity.md) lists differences and known gaps.

## Choose your language

| Implementation | Package | Latest release | Status | Contract |
|---|---|---|---|---|
| TypeScript | [`@lushly-dev/afd-core`](https://www.npmjs.com/package/@lushly-dev/afd-core) and 8 more `@lushly-dev/*` packages | [![npm](https://img.shields.io/npm/v/@lushly-dev/afd-core?style=flat-square&label=npm)](https://www.npmjs.com/package/@lushly-dev/afd-core) | Beta | [1.0](./spec/CHANGELOG.md) |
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
| [Seed library](packages/examples/seed-library) | See how a pending approval becomes a request someone can act on. |
| [Pond](packages/examples/pond) | Rebuild a simulation by replaying a journal of changes. |
| [Chat](packages/examples/chat) | Hand a live conversation over to a WebSocket. |
| [Showcase](packages/examples/showcase) | Try auth, middleware and surface validation. |

## Questions people ask

**Do I need an LLM?** No. A command works from a script, a test or an app with no model present. You can add an agent later.

**Where does MCP fit?** MCP lets an agent discover and call tools. AFD defines how the commands behind those tools behave across callers. If you only need an MCP endpoint, the MCP SDK and a schema library may be enough.

**What about a canvas or a game?** Keep drawing and pointer handling in the UI. Give the underlying operations commands, like moving a layer or exporting a scene. An agent can then check the result without having to hit the right pixel.

**How is AFD built?** Coding agents write much of the code under the maintainer's direction. Independent agent reviews and automated checks run before changes land through a merge queue. There is no routine human review of every pull request. You can [inspect the checks](https://github.com/lushly-dev/afd/actions), [read the release notes](CHANGELOG.md) and [report a vulnerability](SECURITY.md).

## The rest of the repository

The projects here put AFD to work. For example, Loam uses the command registry in the browser. Its UI uses FAST-AF components, which run their stories in Specimen. You can use the AFD libraries on their own.

| Project | What it does | Status |
|---|---|---|
| [Violet](foundations/violet/README.md) | Design tokens and themes | Preview |
| [FAST-AF](foundations/fast-af/README.md) | Web component runtime and components | Preview |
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
        typescript["TypeScript<br/><em>Beta</em>"]
        python["Python<br/><em>Beta</em>"]
        rust["Rust<br/><em>Preview</em>"]
        cpp["C++<br/><em>Preview</em>"]
    end
    subgraph design["Design for agents"]
        direction TB
        violet["Violet<br/><em>Preview</em>"]
        fastaf["FAST-AF<br/><em>Preview</em>"]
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
| **Stable** | Published on the default tag at 1.0 or later, on a final (not release-candidate) AFD contract; breaking changes only in a major version. None yet. |
| **Beta** | Published on the registry's default tag; breaking changes only in a major version (below 1.0, the minor is the major). Now: TypeScript, Python, Botcore. |
| **Preview** | Published, on npm only under the `preview` tag (npm's `latest` stays on a `0.0.0` placeholder, so a plain install never gets a preview); may change in any release. Now: Rust, C++, Violet, FAST-AF, Specimen, Umbel. |
| **In development** | Built and tested here, not published. Now: Loam. |
| **Internal** | This repository's own tooling, not offered for use elsewhere. Now: Alfred, Health. |
<!-- generated:maturity:ladder:end -->

## Contributing

Start with [repository setup](SETUP.md) and [how to contribute](CONTRIBUTING.md). Agents working in this repository should start with [AGENTS.md](AGENTS.md). You can also browse the [project roadmap](docs/features/README.md), [documentation](docs/README.md) and [code of conduct](CODE_OF_CONDUCT.md).

## Author

**[Jason Falk](https://github.com/Falkicon)** · [Sponsor](https://github.com/sponsors/Falkicon)

Jason co-created [FAST](https://github.com/microsoft/fast), an open-source web component system. AFD grew out of 30 years of building interfaces and a question about the next one. What does good UX look like for the agent working alongside you?
