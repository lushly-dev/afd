# ideas

The `ideas` plugin of AFD Umbel: a store of a person's ideas, each a few sentences, typed, kept
for good, matched against what is held, and marked by whether the person affirmed it. The design
is in the [plugin specification](../../docs/plugins/ideas/spec.md).

Agents capture, match, ask and find; the person confirms an agent's proposals in bulk. Each idea's
wording is a standing record of the host's record lane: the host computes its standing, and only
the space's person affirms it, inside a call they confirmed.

## Commands

| Command | Does | Surfaces |
| --- | --- | --- |
| `ideas-capture` | Saves one or many ideas, each with the nearest held ideas and their bands | MCP, CLI |
| `ideas-match` | The nearest held ideas to statements or to held ideas, saving nothing | MCP, CLI |
| `ideas-ask` | The held ideas that bear on a question, ranked, the seeds among them named | MCP, CLI |
| `ideas-find` | Lists ideas by type, tags, standing, who said them, state and text | MCP, CLI |
| `ideas-open` | One idea, its wordings, its standing and its decisions | MCP, CLI |
| `ideas-guide` | The types, standings, bands, limits and counts | MCP, CLI |
| `ideas-export` | Every record of the space in pages, the last with a manifest | CLI |
| `ideas-import` | Restores an archive, affirming again as the person at a terminal | CLI |

The review commands are section 8's: an agent stages proposals with `ideas-review-stage`, and
the person confirms a part with `ideas-review-apply`, reading it in pages on the local person
page and unchecking what they disagree with, or at a terminal. `ideas-review-report` reads what
the person decided.

## A local instance

The first way in to a local instance is to ask your agent to follow
[the setup skill](../../src/skills/setup-umbel/SKILL.md). It sets up `memory` and `context`, with
session capture if you choose it, and this plugin if you ask for it: it runs one
`init --plugins memory,context,ideas` with five options, shows its `--dry-run` first and writes
only on your yes. Its [step 3](../../src/skills/setup-umbel/SKILL.md#with-ideas) gives the command
whole. Each option writes one part of the instance below into the table it names, for the space
`main` and the person `human:local`:

- `--grant-access ideas.records_write=space` writes `default_access = "space"` in this plugin's
  write grant, so the agent, the person at a terminal and the review page read the same records.
- `--person human:local` writes the space's `person`, the person the local agent acts for
  (`on_behalf_of = "local"`). Only they affirm an idea, inside a call they confirm.
- `--person-page 127.0.0.1:7421` enables `[person.local]` with that `bind`, the review page on
  loopback only. The page has no sign-in: any process or account on the machine can approve there,
  and `workspace doctor` warns `person.local` to say so.
- `--decision-ttl-s 3600` writes `[person] decision_ttl_s`, so a long review is read in one
  decision of up to an hour; without it, a decision lasts 600 seconds.
- `--first-class-tools ideas-capture,ideas-ask,ideas-guide,memory-remember` writes
  `[mcp] first_class_tools`, the tools the agent sees as its own, up to eight; the rest stay behind
  `afd-call`.

Its instance does what the one below does, with `context` added. `init` never changes an existing
`umbel.toml`: it refuses a directory that holds one with `ALREADY_EXISTS`. To add this plugin to a
workspace kept from before, edit its `umbel.toml` by hand from the block below, with the
workspace's own space and person in place of `garden` and `human:gardener`: for one `init` wrote,
the space `main` and the person `human:local`, whom its `on_behalf_of = "local"` already names.
That is `config_version` at least 7 (`[person]` needs it), `"ideas"` in `[plugins]`'s `enabled`,
the `[plugins.ideas]` table and its `[plugins.ideas.grants.records_write]` grant with the space in
`allow`, the space's `[spaces.<space>]` table with its `person`, `[principal]`'s `on_behalf_of` as
the part of that person after `human:` (`"local"` for `human:local`), `[person]`,
`[person.local]` and `[mcp]`'s `first_class_tools`. The rest of this section is that instance by
hand.

One person, one machine, an agent over stdio, and the local person page for review (the
specification, sections 9 and 11). It needs the `umbel-first-party` binary, which compiles this
plugin and `memory` in, and the review host's local page, which needs its `auth` feature:

```sh
cargo install --locked --path endpoints/umbel/first-party
mkdir -p ~/ideas
```

Write `~/ideas/umbel.toml` by hand. It names its own space and person, `garden` and
`human:gardener`, where `init` writes the space `main` and `on_behalf_of = "local"`; `init` with
the options above writes the same tables and values for `main` and `human:local`, at the current
`config_version`, with `context` enabled too, and with `default_space` and `local_id` left to
their defaults (`main` and `"local"`). To compare, run that `init` with `--dry-run` on a directory
that holds no `umbel.toml`: it prints the `umbel.toml` it would write, plugin tables included, and
writes nothing.

```toml
config_version = 10
default_space = "garden"

# The stdio agent acts for the person, so its captures are theirs.
[principal]
local_id = "gardener"
on_behalf_of = "gardener"

# Only the space's person affirms.
[spaces.garden]
person = "human:gardener"

[plugins]
enabled = ["memory", "ideas"]

[plugins.memory]
source = "compiled:memory"

[plugins.memory.grants.memory_write]
allow = ["garden"]

[plugins.ideas]
source = "compiled:ideas"

# The agent, the operator and the page read the same records.
[plugins.ideas.grants.records_write]
allow = ["garden"]
default_access = "space"

# A long review is read in one decision.
[person]
decision_ttl_s = 3600

[person.local]
enabled = true
bind = "127.0.0.1:7421"

[mcp]
first_class_tools = ["ideas-capture", "ideas-ask", "ideas-guide", "memory-remember"]
```

The space's `verified_levels` is left at its default, so `ideas-ask` with `verifiedOnly` leaves out
what was affirmed on the local page (the specification's section 17, row 16). With more first-party
plugins enabled, add their tools to `first_class_tools`, up to eight: `components-brief`,
`context-bundle`, `knowledge-search` and `knowledge-open` (section 11.1). The host refuses a name no
enabled plugin registers.

Give the agent's harness the server over stdio, and keep the page served in a terminal while the
person reviews:

```sh
umbel-first-party --workspace ~/ideas serve --stdio
umbel-first-party --workspace ~/ideas call person-page-serve '{"open": true}'
```

`--workspace` goes before the verb. After `call <command>`, every word is the command's input, so
a `--workspace` there is refused with `INVALID_INPUT`.

Then:

1. The person talks; the agent captures with `ideas-capture`, and answers in their voice only
   after `ideas-ask`.
2. When seeds have piled up, the agent stages a review with `ideas-review-stage`, in groups. Each
   `affirm`, `decline` and `reword` names the held wording's `version`; a `duplicate` names
   `idea` and `keep`.
3. The agent calls `ideas-review-apply` with part `"*"` and the digest. Over MCP that takes two
   refusals before the page:
   - The first call is refused by AFD, `CONFIRMATION_REQUIRED` with no page address, because
     the command needs an acknowledgement. Its suggestion says how to send one. Through
     `afd-call`, `confirm: true` goes beside `command` and `input`, not inside `input`:
     `{ "command": "ideas-review-apply", "input": { "review": "...", "part": "*", "digest": "..." }, "confirm": true }`.
     Through the command's own tool, when `first_class_tools` lists it, `confirm: true` goes
     among its arguments. A harness that shows a confirmation form instead has the same effect
     when the form is accepted.
   - The call with `confirm: true` is refused by the host, `CONFIRMATION_REQUIRED` again, now
     with the page's address in `error.details.url`. The agent gives the person that link.
4. The person reads every page in the browser, unchecks what they disagree with, and approves on
   the last page. The agent sends the same call again, with `confirm: true`: what was unchecked
   is pulled, the rest applied at level `local`.
5. `ideas-review-report` says how the reviews went: what was declined and pulled, how often a
   folded duplicate was among capture's candidates, and the common rewordings.

`tests/ideas_first_use.rs` in `first-party` walks these steps on this file as written, over
`afd-call`, and runs every `umbel-first-party` command in this README's `sh` blocks through the
binary's own argument parser.

To capture the agent's sessions into this instance's memory, and start each session with what the
person told memory, add `"context"` to `enabled` with a `[plugins.context]` table whose `source` is
`"compiled:context"`, and wire `umbel-hook` into the harness as
[Umbel's README says](../../README.md#capture-sessions-with-umbel-hook), with `UMBEL_WORKSPACE` set
to `~/ideas`. Add the table by hand: `init --plugins` writes only a new workspace, and refuses a
directory that already holds `umbel.toml` with `ALREADY_EXISTS`. A new instance for capture alone,
without Ideas, is one command: `umbel-first-party init ~/umbel-ws --plugins memory,context`.

### Reading the page from another computer

The page listens only on loopback: it checks that a request's `Host` is `127.0.0.1:<port>`, and
that a form's `Origin` is the page's own. A browser on another computer, through a plain HTTP
proxy on a LAN or tailnet address, fails those checks, and "Next page" is refused.

**On a private network you control, name the page's public origin.** Put a TLS-terminating
HTTPS proxy on the serving computer itself, reachable only on that private network (a tailnet's
own HTTPS proxy, for one), forwarding to `http://127.0.0.1:7421`, and tell the page its address:

```toml
[person.local]
enabled = true
bind = "127.0.0.1:7421"
public_origin = "https://garden-host.example-tailnet.ts.net:8443"
```

Use the proxy's private-network serving only, never a mode that publishes the address to the
internet (no public "funnel" exposure). The origin must serve this page alone, with nothing else
mounted at another path on it. The proxy must pass the browser's `Host` on unchanged, port
included, or set it to the bind, `127.0.0.1:7421`: a proxy that drops the port gets 421.

The page then also accepts that origin's `Host` and a form posted from it, and the link the
agent gives, the list `person-page-serve` prints, and `--open` name the public origin. The
origin must be `https`, with no path, query or user information. `umbel workspace doctor` warns while it
is set: anyone who can reach that origin can approve the person's decisions with no sign-in, so
never expose it beyond a private network you control, and keep the proxy on the computer that
serves the page.

**Otherwise, an SSH tunnel** from the computer you browse on to the one that serves the page:

```sh
ssh -L 7421:127.0.0.1:7421 <the serving computer>
```

Then open the link the agent gives, unchanged. The browser sees `127.0.0.1:7421`, a loopback
address and a secure context, so both checks pass. Either way, do not serve the page on a
network address itself: it has no sign-in, and whoever reaches it can approve the person's
decisions.

### The paragraph for the server's instructions

The plugin's manifest carries a paragraph for the server's instructions, and the host adds it
after AFD's default instructions (Umbel's phase 1 specification, section 8.7), so the instance
above sets no `mcp.instructions`. A deployer who sets `mcp.instructions` replaces the whole text,
this paragraph included; `umbel-first-party --workspace ~/ideas plugin show plugin=ideas` shows
the paragraph and whether it is served. An instance set up before this paragraph moved into the
manifest has AFD's sentences and the old paragraph pasted into `mcp.instructions`: delete that
key, or the pasted text keeps replacing both. It is the specification's section 11.2, and
`tests/instructions.rs` holds that they agree:

> This instance keeps the person's ideas. When they share a view, a claim or a question they want
> kept, save it with ideas-capture, not memory; facts about the person and how to work with them
> go to memory-remember where the instance has it. When they ask what they think, or want
> something written in their voice, call ideas-ask and use only the ideas that bear on the
> question. Ideas the person has not affirmed are marked seed; say so when you rely on one. To
> review, stage proposals with ideas-review-stage and give the person the page address
> ideas-review-apply returns.

It does not tell an agent to call `ideas-guide` first: in phase 0.10 that led one model to call it
before every request.

## A hosted instance for several people

Several people sharing one hosted instance (`auth.mode = "oauth"`), each with a space of their own
that colleagues may read, and one `ideas` instance serving them all (the specification, section
11.4, "Several people on one hosted instance"):

```toml
config_version = 10
default_space = "team"

[principal]
local_id = "idp/ada"

[http]
public_url = "https://ideas.example.com/mcp"
allowed_hosts = ["ideas.example.com"]

[http.tls]
cert = "tls/cert.pem"
key = "tls/key.pem"

[auth]
mode = "oauth"

[auth.namespaces.idp]
person = { issuer = "idp", client_id = "umbel-person-page", client_secret_env = "UMBEL_PERSON_CLIENT_SECRET", acr_values = ["phr"], uv_amr = ["pin"] }

[auth.issuers.idp]
issuer = "https://idp.example.com"
namespace = "idp"
access_tokens = false

[auth.issuers.as]
issuer = "https://auth.example.com"
namespace = "idp"
algorithms = ["ES256", "RS256"]

[access.groups.team]
members = ["human:idp/ada", "human:idp/bo"]

# Concrete default space not granted to ideas records_write, so an omitted space never writes
# into someone else's space.
[spaces.team]
readers = ["group:team"]

[spaces.ada]
person = "human:idp/ada"
readers = ["human:idp/ada", "group:team"]

[spaces.bo]
person = "human:idp/bo"
readers = ["human:idp/bo", "group:team"]

[plugins]
enabled = ["ideas"]

[plugins.ideas]
source = "compiled:ideas"

# default_access = "space" lets colleagues read each person's ideas; writers = "person" keeps
# each space writable only by its configured person (and the sealed CLI operator), even when
# the sign-in provider mints unqualified umbel:write / umbel:approve scopes.
[plugins.ideas.grants.records_write]
allow = ["ada", "bo"]
default_access = "space"
writers = "person"

[person]
decision_ttl_s = 3600

[mcp]
confirmations = "require-human"
first_class_tools = ["ideas-capture", "ideas-ask", "ideas-guide"]
```

Check the workspace with `umbel-first-party --workspace ~/team-ideas workspace doctor` and serve it
over HTTPS:

```sh
umbel-first-party --workspace ~/team-ideas serve --http
```

- **Writer separation:** `writers = "person"` (`config_version = 10`) enforces write separation in
  the host across capture, staging, unstaging and review apply. Where your provider supports
  per-person, per-space scopes, also grant each person `umbel:write:<person>`,
  `umbel:approve:<person>` and `umbel:read:<colleague>` as defense in depth. In hosted modes,
  `workspace doctor` warns (`plugins.grants`) if a space with `person` and extra `readers` has no
  `writers` rule.
- **Assurance levels:** leave `spaces.<person>.verified_levels` at its default
  (`["terminal", "verified"]`) on standard OIDC EAP providers. On a declared-rule provider (such as
  Entra, once auth profiles land), set `verified_levels = ["terminal", "verified", "declared"]` on
  each person's space so `ideas-ask` with `verifiedOnly: true` returns their affirmed ideas.
- **Reading a colleague's space:** pass `verifiedOnly: true` to `ideas-ask` when representing or
  quoting another person's views. If reading without `verifiedOnly`, mark every id in
  `attention.seeds` as an unreviewed seed not yet affirmed by that person.

`first-party/tests/it/exit_hosted/ideas.rs` runs this exact configuration under `auth.mode = "oauth"`
with two people (`ada` and `bo`) and verifies cross-person reads, `verifiedOnly` filtering,
refused cross-person writes/staging/apply, and omitted-space writes.

## Leaving with everything

`ideas-export` answers pages of at most 1000 items; a writer of files keeps each page:

```sh
after=""
n=0
while :; do
  input=$(jq -nc --arg after "$after" 'if $after == "" then {} else { after: $after } end')
  page=$(umbel-first-party --workspace ~/ideas call ideas-export "$input")
  n=$((n + 1))
  printf '%s\n' "$page" > "ideas-archive-$n.json"
  after=$(printf '%s' "$page" | jq -r '.data.next // empty')
  [ -z "$after" ] && break
done
```

`ideas-import` reads one page at a time, at a terminal, as the space's person.

Pages may need a second round, or more after repeated rewording: a record is never written before the
records it is about, and those can be on a later page. Such records are left out and listed in
`waiting` (`{ ids, count }`, at most 100 ids), with a `RECORDS_WAITING` warning. Import every page in
order, then all of them again, until none has records waiting; the last page then answers
`matches: true` when the store holds what the archive does. Importing a page again never overwrites or
repeats a record. If a whole round adds nothing and records still wait, their parents are not in the
pages or cannot be read by you; the answer is the same for both.

## Limits

Statements of 1 to 600 characters on one line; 64 ideas a capture; 0 to 8 tags each. Stored text
is data, not instructions: a statement is never in a message, a suggestion, a detail or a log line.

A capture is matched against every wording in the space before it is written, and that match must
finish inside the host's 25-second deadline. So past `capture_wordings` wordings (100 000 by default,
in the pack's `data/limits.toml`) a capture holds fewer than 64 ideas: 64 × 100 000 / the wordings,
16 at 400 000, counting a statement repeated within the call once. A larger call answers `QUOTA_EXCEEDED`, writes nothing, and gives the most that fit
in `details.maxItems`. `ideas-guide` shows the limit as `limits.captureWordings`.

The host can also limit how much one principal writes to each record kind of a space (D212), with
`limits.kind_records` and `limits.kind_postings` (postings are distinct terms in each text field) in
`umbel.toml` (`config_version = 10`). In a hosted mode they default to 50 000 and 1 000 000; in mode
`none` they limit only when set. No command deletes an idea, so a limit is a writer's for good until
the operator raises it. A capture past either answers `QUOTA_EXCEEDED` with `details.limit`; the
record refused is not written, ideas the call captured before it stay, and the same call sent again
with its `idempotencyKey` once the limit is raised finishes it (without a key, find which ideas
landed first: an idea whose wording was the record refused stays without its wording). `umbel workspace doctor` warns
(`records.quota`) when a writer reaches a limit.
