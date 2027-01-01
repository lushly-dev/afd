# Loam Mail

Mail as a Loam plugin with an engine of its own: a Rust program that holds a person's mail on
their machine and serves it as AFD commands, and `mailapp`, the native app over it, so far its
first steps: [reading mail and replying to a thread](#the-mail-app).

- [The engine's specification](docs/engine.spec.md): what is being built, and in what steps.
- [The plugin's specification](docs/plugin.spec.md): mounting in Loam, approvals, taint per account and the native app.
- [Status](../../../../docs/features/active/mail/STATUS.md): what is done and what is next.
- [The proposal](../../../../docs/features/active/mail/mail.proposal.md): why.

## The engine

`engine/` is the crate `loam_mail` and the program `loam-mail`. It is its own Cargo workspace
and is not part of `pnpm check`.

```sh
cd endpoints/loam/plugins/mail/engine
cargo run -- help
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
```

It is built a step at a time from the specification's section 15. It answers `help` and
`version` and runs a command the registry exposes to the command line, printing its result as
JSON: `loam-mail <command> [input]`. It implements phases B through E and steps F0, F1, F2a, F2b,
F3, F4 and F5: accounts, tokens (agent and approver), sync, threads/messages/attachments/search, senders
and screening, stream/burst/proposed stories, selections, per-account policies, undoable mailbox
changes and proposals, drafts, sending (iCloud over SMTP, Gmail through its API), unsubscribe, grounded records, reply sets, and the Loam
mount package. Whatever came from mail, a file's bytes included, sits in a part of a result
labelled `"trust": "content"`. It syncs an iCloud account over IMAP. To add one, at a terminal on macOS or Windows, with an
[app-specific password](https://support.apple.com/en-us/102654):

```sh
cargo run --release -- mail-account-add '{"provider": "icloud", "address": "<the address>"}'
cargo run --release -- mail-sync
cargo run --release -- mail-status
cargo run --release -- mail-thread-list '{"mailbox": <an id from mail-status>}'
cargo run --release -- mail-search '{"query": "invoice"}'
```

`mail-account-add` is a person's command: it says what it will do and asks, then asks for the
password without showing it, keeps it in the login keychain (service `loam-mail`) or, on Windows,
in Credential Manager (`loam-mail/icloud:<the address>`, a capital letter written as `^` and its
small one), and signs in to check it. Run from a script, it fails with `PERSON_REQUIRED`. On Windows
use PowerShell: Git Bash's own window cannot hide a password, and the command refuses there. In
Windows PowerShell 5.1, write each `"` of the input as `\"`.

So far it has:

- **The data directory** (`src/home.rs`): where it is, and the lock that lets one process own it.
- **The log** (`src/log.rs`): each message's bytes as the provider returned them, one compressed
  file each, named by the SHA-256 of the bytes and checked against it on every read.
- **The store** (`src/store/`): the SQLite tables. `mod.rs` holds what is not derived from the
  log: accounts, mailboxes, each message's identity, which bytes are held, and what a provider
  showed. `derived.rs` holds what is: a message's fields and parts, its thread, where each
  thread shows, and the rebuild that makes all of it again from the log. `senders.rs` holds each
  sender's history with the person, and `screening.rs` the report of the specification's 6.3.
  `classes.rs` holds each inbound message's screening class and each template's count,
  `decisions.rs` the person's decisions on senders and agents' suggestions (7.2 and 7.3), and
  `stories.rs` the stream stories: the bulk mail of each list, or each sender with no list,
  with its kinds and exceptions (section 8), and `bursts.rs` the bursts: a day's flood of
  messages from many senders new to the person, each one flagged story (7.4).
- **What code reads from a message** (`src/derive.rs`, `src/html.rs`): the sender, the subject,
  the date, the ids that join a thread, the parts and the text a person sees, with `mail-parser`
  and `html5ever`; and the evidence of the specification's section 6: hidden text, links, list
  headers, the provider's authentication results, files' real types, the template.
- **The search index** (`src/index.rs`): tantivy over each message's subject and text.
- **The provider interface** (`src/provider/`): what sync asks of a provider, in words that name
  no protocol, and its IMAP implementation, which only reads.
- **Sync** (`src/sync.rs`): a pass over an account, mailboxes taking turns, resumable after any
  stop; `src/store/sync.rs` is what it reads and records in the store.
- **The keychain** (`src/secrets.rs`): where an account's sign-in is kept. Linux has no store yet.
- **The commands** (`src/commands.rs`, the read commands in `src/read.rs`, the sender
  commands in `src/senders.rs`, screening's in `src/screening.rs` and the stories' in
  `src/stories.rs`, over `src/engine.rs`); a message's body is fetched when it is opened
  (`src/fetch.rs`).

Sync is tested against a scripted IMAP server (`tests/support/imap.rs`), the test double the
specification's section 14 asks for. `tests/live.rs` runs a pass against a real iCloud account,
with the sign-in in two files, and reports counts only; it is ignored by default:

```sh
LOAM_MAIL_LIVE_ADDRESS_FILE=<file> LOAM_MAIL_LIVE_PASSWORD_FILE=<file> \
LOAM_MAIL_LIVE_DIR=<new directory> LOAM_MAIL_LIVE_OUT=<results file> \
  cargo test --release --test live -- --ignored --nocapture
```

`tests/live_screening.rs` makes steps C1's and C2's report on a copy of a synced store: it
derives every message again and counts Q2 and the stream stories each grouping would make, then
classes every message and makes every story, and times the lists, the stories and a decision on
the largest sender, counts and milliseconds only. It
refuses the data directory an engine would use (`LOAM_MAIL_HOME`'s or the platform's), since
opening a store brings its schema up to date:

```sh
LOAM_MAIL_LIVE_HOME=<a copy of the data directory> LOAM_MAIL_LIVE_OUT=<results file> \
  cargo test --release --test live_screening -- --ignored --nocapture
```

The readers of strangers' bytes are fuzzed with `cargo-fuzz` and nightly Rust, from `engine/fuzz/`,
for example `cargo +nightly fuzz run body`.

The limits of the specification's section 4.4 are measured by `tests/limits.rs` with made-up
mail. Its small run is part of the tests; the full run is ignored by default. At 500 000
messages every limit was met ([the results](docs/limits-500000-icloud.results.json)):

```sh
LOAM_MAIL_MEASURE_CENSUS=<counts file> LOAM_MAIL_MEASURE_OUT=<results file> \
  cargo test --release --test limits -- --ignored --nocapture
```

It also holds the registry's rules, checked when the engine starts
and by its tests: a destructive command always requires approval, a command with an approval
policy is exposed to the command line only, and every command's name starts with `mail-`.

The [Loam plugins workflow](../../../../.github/workflows/loam-plugins.yml) runs those three
checks when this folder, apart from `docs/`, or the `afd` crate changes.

## Mounting in Loam (by hand, until Loam's step 9)

`mount/` holds the Loam mount package (`mount/loam-app.toml`, `kind = "mounted"`, `plugin.id = "mail"`,
`mount = { prefix = "mail", transport = "http" }`) with `[[mount.tools]]` effects matching the
engine's MCP-exposed commands, except for message rendering and draft file changes, whose effects the entry gives. See
[the plugin specification](docs/plugin.spec.md#12-mounting-by-hand-until-loams-step-9) for the full contract.

1. Start the engine on a fixed port:

   ```sh
   loam-mail serve --port 7461
   ```

2. At the engine's terminal, mint an approver token for Loam and approve the hold:

   ```sh
   loam-mail mail-token-create '{"name":"Loam","role":"approver"}' --out <token-file>
   ```

3. Pack the mount package into a directory containing `app-manifest.json`:

   ```sh
   loam app check endpoints/loam/plugins/mail/mount
   loam app pack endpoints/loam/plugins/mail/mount --out <packed-dir>
   ```

4. Add the mounted instance in a version-4 `loam.deployment.toml` (with `[host] kind = "desktop"`),
   naming the packed mount directory, bearer file, `labels = "per-part"`, `approvals = "shell"`,
   all six released MCP commands' previews (`mail-operation-approve`, `mail-draft-send`,
   `mail-unsubscribe`, `mail-replyset-send`, `mail-sender-screen-batch` and `mail-replyset-part-send`,
   the last two for the mail app by default, with `mail-sender-screen-batch-show` and
   `mail-replyset-part-preview`), `mail-replyset-submit` for fresh-context units,
   and every other command another app may call, the mail app's among them (`expose.apps` is set
   per command). If you trust Mail, agents may also request batch screening and partial
   reply-set sends. Both still require your confirmation.

   ```toml
   deployment_version = 4

   [host]
   kind = "desktop"

   [apps.mail]
   app = "mail"
   package = "<packed-dir>"
   prefix = "mail"
   audience = "person"
   transport = "http"
   url = "http://127.0.0.1:7461/mcp"
   bearer_file = "<token-file>"
   labels = "per-part"
   approvals = "shell"
   tasks = true
   expose = { agent = true, palette = true }

   [apps.mail.commands."mail-operation-approve"]
   expose = { agent = true, apps = true }
   preview = { command = "mail-operation-show", input = ["operation", "digest"] }

   [apps.mail.commands."mail-draft-send"]
   expose = { agent = true, apps = true }
   preview = { command = "mail-draft-show", input = ["draft", "revision"] }

   [apps.mail.commands."mail-unsubscribe"]
   expose = { agent = true, apps = true }
   preview = { command = "mail-unsubscribe-show", input = ["message", "digest", "account"], optional = ["account"] }

   [apps.mail.commands."mail-replyset-send"]
   expose = { agent = true, apps = true }
   preview = { command = "mail-replyset-preview", input = ["replyset", "revision", "createdAt"], optional = ["createdAt"] }

   # Only the app can request batch screening by default. With trust, agents can ask too.
   # The person still confirms the sender decisions.
   [apps.mail.commands."mail-sender-screen-batch"]
   expose = { apps = true }
   preview = { command = "mail-sender-screen-batch-show", input = ["decisions", "digest"] }

   # Only the app can request a partial send by default. With trust, agents can ask too.
   # The person previews and confirms which replies go now.
   [apps.mail.commands."mail-replyset-part-send"]
   expose = { apps = true }
   preview = { command = "mail-replyset-part-preview", input = ["replyset", "revision", "replies", "createdAt"], optional = ["createdAt"] }

   [apps.mail.commands."mail-replyset-submit"]
   expose = { agent = true }

   # Background sync (F8c): exposed to the agent and palette, with `mail-status` reading its state.
   [apps.mail.commands."mail-sync"]
   expose = { agent = true, palette = true }
   task_state = "mail-status"

   # What the mail app calls: `expose.apps` is set per command, never on the instance. A command
   # named here takes its exposure from its own table alone, so each read keeps `agent` and `palette`.
   [apps.mail.commands."mail-status"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-account-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-message-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-thread-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-thread-open"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-message-open"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-attachment-open"]
   expose = { agent = true, palette = true, apps = true }

   # A message's HTML is for the person to look at: the app's alone, never the copilot's, even in a trusted app.
   [apps.mail.commands."mail-message-render"]
   expose = { apps = true }
   effects = ["inspect"]

   [apps.mail.commands."mail-search"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-sender-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-sender-show"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-story-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-story-open"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-story-changes"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-policy-show"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-operation-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-operation-show"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-record-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-draft-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-draft-show"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-unsubscribe-show"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-replyset-show"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-replyset-preview"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-replyset-list"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-replyset-part-preview"]
   expose = { apps = true }

   [apps.mail.commands."mail-sender-screen-batch-show"]
   expose = { agent = true, palette = true, apps = true }

   # These mailbox changes are app-only by default (M49). Trust opens them to agents (D251).
   [apps.mail.commands."mail-selection-create"]
   expose = { apps = true }

   [apps.mail.commands."mail-archive"]
   expose = { apps = true }

   [apps.mail.commands."mail-label"]
   expose = { apps = true }

   [apps.mail.commands."mail-mark"]
   expose = { apps = true }

   [apps.mail.commands."mail-trash"]
   expose = { apps = true }

   [apps.mail.commands."mail-operation-undo"]
   expose = { apps = true }

   [apps.mail.commands."mail-operation-resume"]
   expose = { apps = true }

   [apps.mail.commands."mail-operation-cancel"]
   expose = { apps = true }

   [apps.mail.commands."mail-operation-dismiss"]
   expose = { apps = true }

   [apps.mail.commands."mail-sender-dismiss"]
   expose = { apps = true }

   [apps.mail.commands."mail-record-withdraw"]
   expose = { apps = true }

   [apps.mail.commands."mail-story-dismiss"]
   expose = { apps = true }

   # Trust lets agents snooze threads and manage drafts. Settlement stays with the person.
   [apps.mail.commands."mail-thread-snooze"]
   expose = { apps = true }

   [apps.mail.commands."mail-outbound-settle"]
   # Even when Mail is trusted, only the person can say whether the message went.
   expose = { agent = false, apps = true }

   [apps.mail.commands."mail-draft-file-add"]
   expose = { agent = false, apps = true }
   effects = ["store-write"]

   [apps.mail.commands."mail-draft-file-remove"]
   expose = { agent = false, apps = true }
   effects = ["store-write"]

   [apps.mail.commands."mail-draft-discard"]
   expose = { apps = true }

   [apps.mail.commands."mail-draft-restore"]
   expose = { apps = true }

   # Only the app can create and edit reply sets by default. With trust, agents can prepare
   # answers too. Sending still requires the person's confirmation.
   [apps.mail.commands."mail-replyset-create"]
   expose = { apps = true }

   [apps.mail.commands."mail-replyset-update"]
   expose = { apps = true }

   [apps.mail.commands."mail-draft-create"]
   expose = { agent = true, palette = true, apps = true }

   [apps.mail.commands."mail-draft-update"]
   expose = { agent = true, palette = true, apps = true }
   ```

5. Validate and write the desktop deployment:

   ```sh
   loam deployment check loam.deployment.toml
   loam deployment write --config loam.deployment.toml --host desktop --dist <bundled dist> --out <app data>/site --mounts-out <app data>/mounts.json
   ```

   `mounts.json` holds the copied bearer and must remain private to the person.

**Upgrading a deployment mounted by hand to an engine that sends part of a reply set (step F7j).**
The engine adds `mail-replyset-part-send` and its preview `mail-replyset-part-preview`;
`mail-replyset-send` and `mail-replyset-preview` are unchanged. Regenerate the deployment (steps 3 to
5) from the entry above, which names both new commands for `apps` alone. An older entry names neither,
so each takes what the instance gives a command it does not name: the part preview, a read, is offered
to the copilot through the instance's `agent` and `palette`, and the part send, a destructive change,
to neither, nor can Loam release it without a preview in the entry (`MOUNT_APPROVAL_UNAVAILABLE`).

Loam's desktop suite mounts the engine with this entry on every Linux and Windows run (`test/mail.test.ts`, P5-A9),
against a test build seeded by `loam-mail test-world --seed loam-desktop`, with the mail app beside it.

## Plugin bundle & no-terminal pairing (Loam step 9)

To build the install file for this computer (macOS or Windows) and install it in Loam's desktop app:

```sh
pnpm -F "@lushly-dev/loam-app-mail..." -F "!@lushly-dev/loam-host" build
pnpm -F @lushly-dev/loam-app-mail run pack:plugin   # builds the release engine; writes plugins/mail/dist/mail.loam-plugin
loam-desktop plugin install endpoints/loam/plugins/mail/dist/mail.loam-plugin
```

Loam's Plugins window installs the same file. An account is still added at a terminal, with the
installed engine; the command goes to the engine already running. In Windows PowerShell 5.1:

```powershell
$mail = (Resolve-Path "$env:APPDATA\dev.lushly.loam\plugins\mail\*\engines\windows-x64\loam-mail.exe").Path
& $mail mail-account-add '{\"provider\": \"icloud\", \"address\": \"you@icloud.com\"}'
```

`loam-plugin.toml` declares the Mail plugin bundle (`apps/mail`, `apps/mailapp`, `loam-mail`
`http-service` artifacts, `auth.mode = "approver"`, `labels = "per-part"`, `approvals = "shell"`,
and the command previews and `apps` exposures above) for `loam plugin check` and `loam plugin pack`.

The engine also implements the fixed desktop host invocations from Loam's phase 5 no-terminal
amendment (sections 5.1 and 5.2):

- `loam-mail pair --role <approver|agent> --name <name> --accept-consent`: non-interactive token
  creation (`stdin: null`, no TTY) that stores only the token hash, persists a single 32-byte
  instance identity key `proofKey` (returned unchanged across `pair` calls and preserved across
  `unpair`), journals creation with secrets redacted (`source: "pair"`), and prints strictly one
  JSON object (`{"token","tokenId","role","proofKey"}`) to stdout. Works stopped or while
  `loam-mail serve` is running (forwarding over `/cli`).
- `loam-mail unpair --token-id <tokenId>`: non-interactive, idempotent token revocation that keeps
  `proofKey` intact and works stopped or over `/cli`.
- `GET /health?nonce=<64-lowercase-hex>`: unauthenticated pre-bearer identity endpoint returning
  HTTP `200` and `X-Loam-Proof: <64-hex HMAC-SHA256(proofKey, nonce)>` (with Host and Origin checks
  still enforced; `/mcp` and `/cli` keep strict bearer authentication).

## The mail app

`app/` is `mailapp`, titled Mail, a native Loam app ([the plugin's specification](docs/plugin.spec.md#13-the-native-app)
and [its amendment](docs/app.amendment.md)). So far it is the amendment's F7a and F7b, reading: the inbox
merged across accounts (each account's mailbox of role `inbox`), a mailbox and its snoozed threads,
what needs the person (sync, the screening queue, changes waiting or running, sends of unknown
outcome) and what an agent may change alone, a thread with each message's text, recipients,
links and files and the records agents made about it, and a search of all the mail. Its routes are
`inbox`, `mailbox/<id>`, `mailbox/<id>/snoozed`, `thread/<id>` and `search`. In a thread it
writes a reply to the newest message as a draft and sends it (F6's slice): Send asks in Loam's
slot with the draft as `mail-draft-show` shows it; if the draft changed since, it shows the draft
again and sends nothing. Whatever came from mail is shown as text, with characters a person
cannot see escaped. Each sender's address is beside its name: in a thread, and in a list's rows
and a search's hits, which the engine's step F7b gives both. It reads its views again when the
mail is changed through Loam (its `events` grant), and when the window regains focus and every
minute while it is visible, for what sync brought. It holds no mail and has no commands of its
own: its `calls` grant names the mounted instance `mail`'s reads and F6's `mail-draft-create`,
`mail-draft-update` and `mail-draft-send`, each of which the instance's entry must expose to apps
(step 4).

From F7g it also has `screening`, where the person picks senders to screen in or block and decides
on at most 19 at once through the held `mail-sender-screen-batch`, asked in Loam's slot with
`mail-sender-screen-batch-show`'s preview (the same path accepts a sender suggestion in `waiting`),
and `stories` and `story/<id>`, which mark what changed since the person last looked, act on a
story one account at a time, unsubscribe from a member's list with the held `mail-unsubscribe`, and
dismiss a proposed story. The stories' cursor is the one value it keeps across sessions, in the
browser's `localStorage` under `mailapp:mail:stories-cursor`; losing it only resets "since you last
looked" to now.

From F7m a message its sender laid out is shown as they laid it out, with its own pictures, in
Loam's content frame (`loam-content-frame`), from `mail-message-render`. Nothing in it runs, loads or
opens: pictures from the internet are counted and left out, and a link says where it goes when
pointed at. "Show as text" shows its words instead, as it does by itself for a plain message, for one
that does not fit, on a Loam older than the frame, and where the deployment's entry for `mail` does
not name `mail-message-render` (step 4), as an entry written before F7m does not: Loam then gives it
to nobody. A message over 1 MiB is held without its pictures' names, so its own pictures are left out
too, and so is one that only a style names.

A message's files are listed by name, type and size, each with Save ([#6082](https://github.com/lushly-dev/afd/issues/6082)): Loam asks where it
goes, gives it a plain file name whatever its sender called it, and marks it as downloaded from the
internet, so Windows and macOS treat it as they do a browser's download. The app reads the file with
`mail-attachment-open`, which the deployment's entry for `mail` must name (step 4), up to 64 MiB, and
never opens it. On a Loam older than its file save the files are only named, and
`loam-mail mail-attachment-open` at a terminal still gives one.

From F7i it also has `drafts` and `draft/<id>`: the open drafts and the discarded ones with when
each goes, a new message from the account the person picks, a draft with each recipient's reason
(a recipient the person has never written to is marked new), discard and restore, and Send, held
and asked in Loam's slot with `mail-draft-show`'s preview. Loam shows a send whole only up to 79
recipients without files and 64 KiB. The view explains what to shorten if the question would be too long.

If you copied an older deployment, add the `mail-draft-file-add` and `mail-draft-file-remove`
entries from step 4 to enable attachments.

Choose **Attach file** in a new message or a reply, then pick a file on your computer. Check its
name and size and use **Remove** to take it off the draft. The send question includes every file's
name, size, detected type and SHA-256. Up to ten files fit, with fewer recipients for each file.
The whole encoded message must fit in 20 MB for iCloud or 25 MB for Gmail, or less if the server
says so. Mail checks the space before reading the file. Reply sets take no files.

A thread can be snoozed until a day the person picks. The inbox lists each send whose outcome is
not known, and the person settles it with "It went" or "It did not go"
(`mail-outbound-settle`). The app never sends one again itself. If you copied an older deployment
entry by hand, add `agent = false` to this command's `expose` table before trusting Mail.
Without it, trust lets an agent answer on your behalf.
If you installed an older Mail plugin, rebuild and reinstall it with the updated entry
before trusting it. Editing the source alone does not change an installed bundle.

```sh
pnpm -F "@lushly-dev/loam-app-mail..." -F "!@lushly-dev/loam-host" build
pnpm -F @lushly-dev/loam-app-mail test
pnpm -F @lushly-dev/loam-app-mail run pack   # to dist/package
```

Add it beside the instance, in the same `loam.deployment.toml`:

```toml
[apps.mailapp]
app = "mailapp"
package = "<endpoints/loam/plugins/mail/app/dist/package>"
```
