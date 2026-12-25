# Mail phase 0: measurement tools

These tools produce the numbers the [proposal](../mail.proposal.md#7-measurement-and-exit-criteria)
asks for before any specification is written. They are not the engine.

| Tool | Step | State |
| --- | --- | --- |
| [`census.py`](census.py) | 0.1 and 0.2: counts from a real mailbox, and what the provider offers | Run on the owner's iCloud account 2026-11-10 and Gmail account 2026-11-11 |
| [`store-bench/`](store-bench/src/main.rs) | 0.3: a local store at mailbox size | Run with a default shape and with the iCloud census's shape; every threshold met |
| [`gmail_probe.py`](gmail_probe.py) | The engine's step B0: what Gmail's API does (read-only by default, plus opt-in `write-probe`) | Read-only run on the owner's Gmail account 2026-11-24 and 2026-12-01 (refresh token refused after 183 hours); opt-in `write-probe` run 2026-12-04, every probe answered and the mailbox left as it started but for the one message it sent itself |

## The census

`census.py` opens one account over IMAP and writes a file of counts. Python 3.10 or later, standard
library only.

```sh
# A trial on the first 500 messages of each mailbox, then the whole account.
python3 census.py --provider icloud --user you@icloud.com --limit 500 --out trial.counts.json
python3 census.py --provider icloud --user you@icloud.com --out icloud.counts.json
python3 census.py --provider gmail --user you@gmail.com --out gmail.counts.json
# Leave out any mailbox that lists more than 100 000 messages:
python3 census.py --provider icloud --user you@icloud.com --skip-over 100000 --out rest.counts.json
```

It prompts for the password, or reads it from `--password-file`; it is never an argument. iCloud
needs an app-specific password. Gmail needs an app password; if Gmail refuses one, the census needs
an OAuth sign-in it does not have yet.

**What it reads.** For every message: the size, the date, the structure and a fixed list of headers
(sender, recipients, subject, the list and bulk headers, the threading headers and whether an
authentication result is present). For a sample of messages in recurring templates: the first
128 KiB of the body, up to `--sample-mb` megabytes in all (300 by default), because Gmail limits
IMAP downloads to 2 500 MB a day.

**What it cannot change.** Every mailbox is opened read-only and every fetch uses `BODY.PEEK`, so no
message is marked read and nothing is moved or deleted.

**What it writes.** Counts and distributions only. Addresses, subjects and thread ids are hashed
with a key that exists in memory for the run alone, and no hash is written. Mailbox names are not
written. The counts still describe a real person's mail, so keep the file out of this repository:
the records of the owner's runs below were removed from it
([#2687](https://github.com/lushly-dev/afd/issues/2687)), and only the summaries here remain.

**What it answers.** Q1, the share of all messages in a recurring template with no
list-unsubscribe header, with the share of inbound mail alone and a variant that leaves replies out
beside it; Q2, the share of mail from senders the person never wrote to that a lookup can decide; the
size, thread, sender and year distributions; how often two messages that share a template by their
headers also share one by their body; the server's capabilities before and after sign-in; and the
fetch rates it saw.

**Whose mail is yours.** Mail from the account's address counts as yours, as does mail from any
address found on your sent messages, which covers aliases and send-as addresses. Add others with
`--alias`.

**If the connection drops.** The census reconnects once per batch and carries on. The file records
how many messages were listed and how many were read. A run is complete only when every mailbox
was listed and every listed message was read in full; otherwise the file is marked
`"complete": false` and the exit code is 6, so a partial run cannot pass for a whole one.

**Messages the server lists but does not return.** When a fetch succeeds and has no answer for a
listed message, the census counts it as `listed_not_returned` and the run stays complete. A message
deleted during the run looks like this. So do messages iCloud lists and never returns: see the
iCloud run below.

**A known limit.** The body comparison reads only the first 128 KiB of a message and does not
collapse repeated table rows, so it under-reports how often two messages share a body shape. It is
a check on the header-level template, not a measure the thresholds use.

## The iCloud run

Run 2026-11-10 on the owner's iCloud account, whole account, with version 3 of the tool. Its record
is not kept in the repository. Version 3 named the count of messages listed but not
returned `vanished_before_fetch`; version 4 calls it `listed_not_returned`.

| Measure | Result | Threshold | Outcome |
| --- | --- | --- | --- |
| Q1: messages in a recurring template with no list-unsubscribe header, of all messages | 3.9% | at least 2 in 10 puts extractors in the first specification; under 1 in 10 leaves them out | Left out |
| Q2: mail from senders never written to that a lookup decides | 98.4% | at least 8 in 10 | Met |

The run read 296 697 messages (7.9 GB) in 32 mailboxes, complete and with no errors. 93% of inbound
mail carries a list-unsubscribe header, 95% of it comes from the ten largest senders, and 4 583
messages from strangers are left for judgment. The header pass read 197 messages a second.

**Listed but not returned: 8 259 messages.** The server listed 304 956 messages and returned
296 697. A second read-only pass hours later found the same 8 259 missing: all in the largest
mailbox, among its highest UIDs, with no duplicates and nothing lost in parsing. A fetch for one of
them alone succeeds and returns nothing. The owner deleted nothing during the run. The cause is not
known; entries the server's listing keeps for messages it cannot serve would explain it. One other
report of the same behaviour on an Apple account exists
([imap-mcp issue 54](https://github.com/lswith/imap-mcp/issues/54)), also unexplained. At 2.9% of the
mailbox's listing they cannot move Q1 or Q2 across a threshold. The engine's sync must expect them:
it cannot wait for every listed message before it calls a mailbox synced.

**One folder is 93% of the account.** The largest mailbox holds 283 721 of the 304 956 listed
messages. The owner identified it as mail from GitHub that an automation files there, which he is
keeping for now as a test of large folders and, later, of a whole-folder delete. So the whole-account figures mostly describe GitHub notifications. A second run on
2026-11-11 left that mailbox out (`--skip-over 100000`, tool version 5): 21 248 messages,
complete, every listed message returned.

| Measure | Whole account | Without the largest mailbox | Threshold |
| --- | --- | --- | --- |
| Q1 | 3.9% | 12.1% (15.1% of inbound) | at least 2 in 10 in; under 1 in 10 out |
| Q2 | 98.4% | 60.9% | at least 8 in 10 |
| Inbound mail with a list-unsubscribe header | 93% | 31% | |
| Inbound mail from the ten largest senders | 95% | 19% | |
| Messages from strangers left for judgment | 4 583 | 4 584 | |

Without that mailbox Q1 falls between its two thresholds and Q2 is not met: four in ten messages
from strangers carry no list or bulk header and fit no recurring template. Most of this mail is
from 2010 to 2021. Which figures describe the mail the client is for is the owner's decision in
step 0.4.

## The Gmail run

Run 2026-11-11 on the owner's Gmail account with version 5 of the tool, over IMAP with an app
password, reading All Mail (which leaves out Spam and Trash). Its record is not kept in the
repository: 17 937 messages (1.8 GB), complete, no errors, every listed
message returned, in 131 seconds.

| Measure | Result | Threshold | Outcome |
| --- | --- | --- | --- |
| Q1 | 3.7% (4.0% of inbound) | at least 2 in 10 in; under 1 in 10 out | Left out |
| Q2 | 85.3% | at least 8 in 10 | Met |

80% of inbound mail carries a list-unsubscribe header, 2 359 messages from strangers are left for
judgment, and the ten largest senders account for 24% of inbound mail. Mail by year rises from
1 536 in 2024 to 4 964 in 2025, with 2 479 so far in 2026. Gmail advertises CONDSTORE, IDLE, MOVE
and its own extensions, and not QRESYNC.

## The three runs together

| Run | Messages | Q1 | Q2 |
| --- | --- | --- | --- |
| iCloud, whole account | 296 697 | 3.9% | 98.4% |
| iCloud, without the largest mailbox | 21 248 | 12.1% | 60.9% |
| Gmail | 17 937 | 3.7% | 85.3% |

Q1 is under one in ten in two runs and between the thresholds in one. Q2 is met in two runs and
missed in one. What follows from that is the owner's decision in step 0.4.

## The Gmail API probe

`gmail_probe.py` is the engine's step B0 ([section 5.5](../../../../../endpoints/loam/plugins/mail/docs/engine.spec.md#55-gmail)).
It signs in to one Gmail account with the person's own OAuth client and reads it through the
Gmail API, then writes a file of counts. Python 3.10 or later, standard library only.

```sh
# Read-only (default): opens the system browser and receives Google's answer on a loopback port.
# This starts the refresh token's clock in ~/.config/loam-mail/gmail-probe-token.json.
python3 gmail_probe.py signin --client-file ~/.config/loam-mail/gmail-client.json
# Then, and again seven days or more after signing in:
python3 gmail_probe.py probe --client-file ~/.config/loam-mail/gmail-client.json --out gmail-probe.results.json

# Opt-in write probe (owner approved 2026-12-03 UTC): uses a separate write token file by default
# (~/.config/loam-mail/gmail-probe-write-token.json) and requests only allowlisted scopes.
python3 gmail_probe.py signin --scopes modify,send --client-file ~/.config/loam-mail/gmail-client.json
python3 gmail_probe.py write-probe --client-file ~/.config/loam-mail/gmail-client.json \
    --message-id <id> --label <label-id-or-name> --probe-trash --send-to-self \
    --out gmail-write-probe.results.json
```

**The client.** A Desktop app client from Google's console. On 2026-12-03 UTC the owner decided to
move the personal client from testing status to production (unverified, within Google's 100-user
cap) to avoid the seven-day refresh-token expiry. Publishing needs the console's Branding page to
name an app, a support address, a home page and a privacy policy on an authorized domain; the
owner gave `afd.dev` for both and published the client on 2026-12-04. A token outlived testing
status's limit there ([the production client's run](#the-production-clients-run)). The
client file and token files (`gmail-probe-token.json` for read-only,
`gmail-probe-write-token.json` for write scopes, readable by the user alone) are read from disk,
never from arguments. Signing in again over a kept token needs `--replace`, because it restarts the
clock the second run measures. The probe makes its own folder private; a folder named with
`--token-file` that others can open is refused before the browser opens.

**What it cannot change.** By default (`signin` and `probe`) it asks for `gmail.readonly` alone and
refuses a grant of more, and its HTTP layer refuses any request to the Gmail API's host that is not
a `GET` of the API and any other request but a `POST` to Google's token endpoint, before it is
sent. A client file that names a sign-in or token address other than Google's is refused, since the
secret is sent there.

**The opt-in write probe (`write-probe`).** `signin --scopes` accepts only comma-separated names
from `readonly`, `modify` (`gmail.modify`), and `send` (`gmail.send`) — never `mail.google.com/` —
and still refuses any grant that does not match the exact scopes asked. `write-probe` constructs a
per-run HTTP write allowlist limited to the exact endpoints enabled by its flags:

- `--label <id-or-name>` with `--message-id <id>`: resolves the label, refuses protected system
  labels (`INBOX`, `TRASH`, `SPAM`, `SENT`, `DRAFT`, `CHAT`), toggles the label via
  `messages.modify`, checks `format=minimal`, and restores it in a `finally` block (including after
  a dropped connection or 5xx on the forward call, falling back to restoring the exact starting
  label set if Gmail altered sibling labels), recording `ended_as_started`.
- `--probe-trash` with `--message-id <id>`: refuses messages already in `TRASH`, `SPAM`, `SENT`, or
  `DRAFT`; tests `messages.batchModify` adding `TRASH` (the HTTP allowlist inspects the JSON body
  and refuses any `ids` other than `[<id>]`), records which system labels were added/removed and
  whether user labels stayed intact, and restores via `batchModify` (falling back to `untrash` +
  `modify` if needed). If `batchModify` returns `400`, it probes `messages.trash` +
  `messages.untrash` so one run answers both paths.
- `--send-to-self`: reads `profile.emailAddress` and sends one clearly marked probe message only to
  the account's own address (`messages.send`, never retried on error so it cannot duplicate mail),
  then verifies via `messages.get` (`format=minimal`) and `messages.list` (`labelIds=SENT`) whether
  the sent copy appears in `SENT` without an append. Use `--scopes modify,send` or `--scopes
  readonly,send` so `profile` and `SENT` can be read.
- Permanent delete endpoints (`DELETE`, `messages.delete`, `messages.batchDelete`) are never
  allowlisted. Scope refusals (`403`) are recorded cleanly as observations without mutating mail.

**What it answers.** The calls and the quota a sync spends, from [Google's published cost of each
method](https://developers.google.com/workspace/gmail/api/guides/quotas) (effective 2026-05-01 in
tool version 3: `messages.get` at 60 units for `raw` and 20 for `metadata` or `minimal`, against a
6 000 units/minute per-user ceiling; tool versions 1 and 2 counted 5 for every `messages.get`),
since Gmail does not report one, and the rate listing and fetching reach (`--workers`
sets how many requests are in flight); rate-limit answers, retried and counted; one history sync
from the current history id and from the newest and oldest sampled messages, and what a history
id too old returns; whether the metadata form's headers match the raw form's header block, the
question of whether a header block can be had without the whole message, by size, with up to
`--large-sample` messages over 1 MiB found by a search (`larger:1M`), since the newest mail is
mostly small; and, on a second run, whether the refresh token still works and how old it is.
The comparison is made after unfolding and collapsing spaces, so `same` is not byte-exact.

**The refresh token's outcome.** `ok`; `refused`, Google's `invalid_grant`, which is the token
refused or expired; or `client_refused`, the client itself refused. Both refusals write the
record and exit 4. An outage, a rate limit or an answer that cannot be read at the token endpoint
says nothing about the token: it exits 5 and records nothing. A failure after a good refresh
writes what was learned, with `complete: false`, and exits 5.

**What still awaits a live run.** Nothing. The last check, a run with no new sign-in 212.8
hours after the write token was issued, found the token refreshed with the client in production
([the production client's run](#the-production-clients-run)).

**What it writes.** Counts, timings, status codes and error reasons. No address, subject, label
name, message id, thread id or token.

## The Gmail API run

Run 2026-11-24 on the owner's Gmail account with version 1 of the probe, one request at a time,
straight after signing in. The record is [`gmail-probe.results.json`](gmail-probe.results.json):
complete, no errors, in about 3 minutes by the terminal's clock.

| Measure | Result |
| --- | --- |
| Messages and threads | 18 247 and 17 372 |
| Listing ids, 500 a page | 1 495 a second |
| A message in raw form, a request | about 0.23 s for the newest 200 (10.6 MB); about 1.4 s for 20 over 1 MiB (116 MB) |
| Refused for the rate | 12 of 232 raw-form requests, `403 rateLimitExceeded`, each retried and answered |
| Quota of the run and a first sync | 2 327 units for the run and 185 listing + 91 235 fetching by tool version 1's pre-May-2026 table (5 units per `messages.get`); by [Google's May 1, 2026 table](https://developers.google.com/workspace/gmail/api/guides/quotas) (60 for `raw`, 20 for `metadata`), the same calls are 18 387 units and a first sync of 18 247 raw messages is 185 listing + 1 094 820 fetching (about 182.5 minutes at the 6 000 units/minute per-user ceiling) |
| History from 12 300 behind the current id | 678 records, 202 adding messages |
| History from an id far too old | `404`, `NOT_FOUND`, `notFound` |
| Metadata headers against the raw header block | names the same in all 220; values the same in 84 of the newest 200 and none of the 20 large |

What follows for the engine is in [section 5.5 of its specification](../../../../../endpoints/loam/plugins/mail/docs/engine.spec.md#55-gmail):
a header block comes only with the whole message, an expired history id answers `404`, and the
rate is Gmail's to set: it refused one raw-form request in 19 at one request at a time, for a
reason the record cannot narrow to the user, the project or the kind of request.

The second run, 2026-12-01 at 17:00 UTC, 183 hours after signing in, ran `probe` alone, with no
new sign-in. Google's token endpoint refused the refresh token: `400`, `invalid_grant`, "Token has
been expired or revoked." The probe exited 4, read nothing more and wrote
[`gmail-probe-second.results.json`](gmail-probe-second.results.json). Google's answer does not
say whether the token expired or was revoked; it matches
[Google's documented seven-day limit](https://developers.google.com/identity/protocols/oauth2#expiration)
for a client in testing status. The engine reports such a refusal as `SIGN_IN_REQUIRED`
(section 5.5); on 2026-12-03 UTC the owner decided to move the personal client to production
(unverified) to avoid weekly expiry.

## The write probe's run

Run 2026-12-04 at 20:20 UTC on the owner's Gmail account with version 2 of the probe, 0.12 hours
after a sign-in that Google granted `gmail.modify` and `gmail.send`, with the client in production.
The record is [`gmail-write-probe.results.json`](gmail-write-probe.results.json): complete, no
errors, 14 calls, 247 units by tool version 2's pre-May-2026 table (5 units per `messages.get`) —
337 units by [Google's May 1, 2026 table](https://developers.google.com/workspace/gmail/api/guides/quotas),
where the six `minimal` reads cost 20 units each — and no request refused for the rate.

| Probe | Result |
| --- | --- |
| One of the owner's labels added with `messages.modify`, then removed | `200` both ways; the change read back; the message ended as it started |
| `TRASH` added with `messages.batchModify` | `204`; Gmail added `TRASH`, removed `INBOX` and kept `CATEGORY_UPDATES`; the message had none of the owner's labels |
| `TRASH` removed and `INBOX` added back with `messages.batchModify` | `204`; the message ended as it started, so `trash` and `untrash` were not needed |
| `messages.send` to the account's own address | `200`; labelled `SENT`, `INBOX` and `UNREAD`, and listed under `SENT` with no append |

What follows for the engine is in [section 5.5 of its specification](../../../../../endpoints/loam/plugins/mail/docs/engine.spec.md#55-gmail):
a label change and trash work with `gmail.modify` held (the token also held `gmail.send`, which
grants no label access by Google's documentation), and Gmail keeps a sent copy itself.
The probe's one lasting change is the message it sent, by design.

## The production client's run

Run 2026-12-13 at 17:00 UTC on the owner's Gmail account with version 2 of the probe, `probe`
alone, with no new sign-in: 212.8 hours after the sign-in of 2026-12-04 at 20:13 UTC that the write
probe used, past the 183 hours at which testing status's token was refused. Google's token endpoint
refreshed the token (`outcome: ok`, its scopes still `gmail.modify` and `gmail.send`) and the run
read on. The record is [`gmail-probe-production.results.json`](gmail-probe-production.results.json):
complete, no errors, in about 3 minutes by the terminal's clock.

| Measure | Result |
| --- | --- |
| The refresh token, 212.8 hours after sign-in | refreshed |
| Messages and threads | 15 116 and 14 368 |
| Listing ids, 500 a page | 1 285 a second |
| A message in raw form, a request | about 0.25 s for the newest 200 (9.5 MB); about 1.25 s for 20 over 1 MiB (116 MB) |
| Retried for the rate | 16 retries after `403 rateLimitExceeded`, every request answered in the end |
| Quota of the run and a first sync | 2 377 units for the run and 155 listing + 75 580 fetching by tool version 2's pre-May-2026 table (5 units per `messages.get`); by [Google's May 1, 2026 table](https://developers.google.com/workspace/gmail/api/guides/quotas) (60 for `raw`, 20 for `metadata`), the same calls are 18 417 units and a first sync of 15 116 raw messages is 155 listing + 906 960 fetching (about 151.2 minutes at the 6 000 units/minute per-user ceiling; tool version 3 uses this table, [#5092](https://github.com/lushly-dev/afd/issues/5092)) |
| History from 33 150 behind the current id | 8 474 records, 199 adding messages |
| History from an id far too old | `404`, `NOT_FOUND`, `notFound` |
| Metadata headers against the raw header block | values the same in 38 of the newest 200 and none of the 20 large |

Between the sign-in and this run the same client signed in twice more, each for a token of its own
that left this one untouched: the engine's sign-in for step B7 on 2026-12-05 at 08:28:55 UTC
(`gmail.readonly`) and the sign-in for step D2's live run on 2026-12-06 UTC (`gmail.modify`).

So this token, from a client in production, outlived the seven days Google documents for a token
from a client in testing status: it lived at least 212.79 hours. How long it lives beyond that is
not verified; by Google's
[documentation](https://developers.google.com/identity/protocols/oauth2#expiration) it lasts
until something ends it: a revocation, six months unused, a password change (the token holds Gmail
scopes) or the limit on tokens a client holds for one account.

## The store measurement

`store-bench` imports synthetic messages into SQLite tables shaped for mail and a tantivy index, then
measures what the proposal's Q3 asks for. It needs a Rust toolchain; it uses the `rusqlite` and
`tantivy` versions Umbel's embedded store pins.

```sh
cd store-bench
cargo build --release
./target/release/loam_mail_store_bench --messages 500000 --out ../store-500000.results.json
# With a census file, the shares of templated mail and of replies follow it:
./target/release/loam_mail_store_bench --messages 500000 --census path/to/your.counts.json
# Place the temporary run folder inside a chosen parent folder instead of the system temp directory:
./target/release/loam_mail_store_bench --messages 500000 --dir path/to/scratch
```

By default, `loam_mail_store_bench` creates a fresh run folder inside the system temporary directory
and deletes it when the run finishes. With `--dir <folder>`, it creates `<folder>` if it does not
exist yet, runs inside a new subfolder of its own there, and deletes only that subfolder afterwards,
leaving `<folder>` and anything already in it untouched. An interrupted run (such as Ctrl-C or a
kill) leaves its `loam-mail-store-bench-*` folder behind to be deleted by hand.

Results of 2026-11-10 on an Apple silicon Mac, with the default shape (six in ten
messages from recurring templates, three in ten joining an existing thread):

| Measure | Threshold | 100 000 messages | 500 000 messages |
| --- | --- | --- | --- |
| Import, store side | at least 500 a second | 9 169 a second | 11 443 a second |
| List 50 threads, 95th percentile | 50 ms | 1.85 ms | 7.36 ms |
| Search and read back 50 threads, 95th percentile | 200 ms | 0.94 ms | 1.82 ms |
| Size on disk against the messages' bytes | at most 3 times | 1.63 times | 1.61 times |

With the iCloud census's shape (82% of messages from recurring templates, 67% joining an existing
thread, 2 906 senders), 500 000 messages gave: import 14 455 a second, list 4.13 ms, search 1.83 ms
and 1.66 times the size ([`store-500000-icloud.results.json`](store-500000-icloud.results.json)).
Every threshold is met.

The files are [`store-100000.results.json`](store-100000.results.json) and
[`store-500000.results.json`](store-500000.results.json). At 500 000 messages the tables took
1.74 GB and the index 0.52 GB for 1.41 GB of text.

**What these numbers do not show.** The text is made up: pseudo-words drawn so that a few are common
and most are rare, in plain text with no HTML. Only the shares of templates, threads and senders follow the census; the text does not. Queries ran
straight after the import, with the files still in the operating system's cache, so a first read
after a restart will be slower. One process wrote and read; nothing ran beside it. The list reads
by offset, and its slowest reads are the deepest pages. The harness was not independently
reviewed. The time and rate thresholds are met by a factor of six or more, and the size is a little over
half its limit, so these gaps would have to matter a great deal to change the answer.

## Tests

```sh
python3 -m unittest test_census test_gmail_probe -v
cargo test --manifest-path store-bench/Cargo.toml
```

The probe's tests run it against a fake Gmail API, a fake token endpoint and a fake browser on
127.0.0.1: the sign-in with PKCE and its state (both read-only and `--scopes modify,send`, with
separate default token files), a broader or partial grant refused and not kept, the read-only guard
and the per-flag `write-probe` HTTP allowlist (including single-id enforcement on `batchModify`),
the private token file, outages told apart from an expired token, rate limits retried (and
`messages.send` never retried), history too old, the large-message search, label toggle/restore,
`batchModify` to `TRASH` (both `204` success and `400` fallback to `trash`/`untrash`), self-send
`SENT` verification, `403` scope refusals, Google's May 1, 2026 quota table and first-sync
estimates against the committed offline fixtures, and no address, subject, label name, id or token in
the output. The census's tests cover the fingerprints, the response splitter, the aggregation, and whole runs against a fake
connection: an iCloud-like and a Gmail-like account, a mailbox name sent as a literal, a dropped
connection that recovers and one that does not, a mailbox that cannot be listed or opened,
structures that cannot be fetched, a message listed but not returned, a mailbox left out by size, and the byte cap. They assert that only commands
that cannot change anything are sent, and that no address, subject, mailbox name or hash reaches
the output. They use no network beyond 127.0.0.1. The `store-bench` tests check that `--dir` keeps
existing files and removes only its own run subfolder (including when `--out` fails), that a new
`--dir` and the default temp folder both work, and that an empty `--dir` is rejected.
