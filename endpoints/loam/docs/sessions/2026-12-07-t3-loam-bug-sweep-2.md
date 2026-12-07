# Bug sweep 2: stage B's copilot limits, a pinned preview for every entry, and the desktop's WebDriver stalls

- Date: 2026-12-07
- Area: every other area
- Pull request: [#4560](https://github.com/lushly-dev/afd/pull/4560), on `t3/loam-bug-sweep-2`

[#4042](https://github.com/lushly-dev/afd/issues/4042): stage B's `readApps` set `hostKind` from
the projection it loaded and re-read `loam.limits`, but not `copilot.turn` and `copilot.sessions`.
It now reads both, as the late load, tab sync and trust do. A new R3 case in `limits.test.ts`
counts the `copilot.turn` row's reads for a hosted boot loading a static projection (0, then 1), a
static one loading a static one (1, then 2) and a hosted one loading a hosted one (0, then 0). The
first two failed before the change. A static boot loading a hosted projection reads no row in stage
B either way. That stage B then enforces the defaults shows only in a copilot turn's run record, so
no unit covers it. It runs the same call.

[#4245](https://github.com/lushly-dev/afd/issues/4245): the issue's premise is narrower than it
reads. The preview's read goes through the instance's `call`, which pins every command whose schema
takes `space`, so a read that takes `space` already ran in the pinned space whether or not
`preview.input` listed it. The real gap was a read that takes no `space` beside a send that does,
or the reverse. `previewSource` now refuses both for an entry without `optional`, before any read or
confirmation, and judges that entry's required keys on what the send is sent, so a listed `space`
the call leaves out is the pinned one. The refusal now suggests a read that takes `space`, and listing it in
`preview.input` for an entry with `optional` only, since listing makes it required. Entries with `optional` keep N6's rule unchanged. Mail is the only shipped entry
with previews. Neither its held commands nor its previews take `space`, so the pin never applies
and nothing changes for it. Kernel tests cover the two refusals, a listed `space` the pin fills,
a read that takes `space` though `preview.input` omits it, and Mail's case. The first three failed
on the base; the last two pin existing behaviour. Spec 7.2 now states the rule for every entry.
The first version of this change applied N6's rule to every entry; both reviewers found that it
refused that working read and that its spec sentence was wrong for a call omitting `space`.

The merge queue first refused this change on Loam's bundle budget: with what landed ahead of it, the
kernel's `late` chunk measured 200,034 bytes of its 199,950 ceiling. A raise needs an approved
amendment since D115 ended, so the change gave the bytes back instead. `previewSource` now runs one
path for both kinds of entry, and the `preview-pinned` refusal has one shorter suggestion, which asks for the listing only of an
entry with `optional`.
The chunk measured 199,942 on `main` 6ee553771 with this change.

[#4461](https://github.com/lushly-dev/afd/issues/4461): the job log of run 47636901303, attempt 1,
shows the cause is not tauri-driver's start-up or the budget. "WebDriver start" is `pollPageJob`'s
first `execute/sync`, not the session's start. The session answered the first two mail tests. Then
one `execute/sync` went unanswered, webdriverio's own 180 s `connectionRetryTimeout` fired on it
too, and every later command in the session queued behind it. `mail.test.ts`'s `bounded` was meant
to fail every later command at once after a hang, but the harness's budget (43 s) always ran out
before its 45 s timer, so `hung` was never set: five tests waited out 43 s each, and the sixth 45 s.
The harness now raises `WebDriverStallError` when the start or a poll stays unanswered for
`min(5 s, budget / 2)`, and `bounded` marks the session hung on it; the harness's budget there is
now 38 s, so its grace on a late poll and its process note end before the 45 s timer. On Linux the error carries
`processNote`, the default for every caller of `pollPageJob`: the state and CPU
share of the app, its WebKit web and network processes, WebKitWebDriver and tauri-driver, with the
load average. A web process near 100% would point at a busy page, every process asleep at the
driver, and a load far over the CPUs at the runner. Which of these it was stays unknown until it
recurs.

[#4432](https://github.com/lushly-dev/afd/issues/4432): "timed out waiting on WebDriver poll" did not
prove a stall. When a job stays pending in the page for the whole budget, polls run every 25 ms, and
the deadline often falls while one is out. The harness then blamed WebDriver. A poll still out when
the budget ends now gets until `min(5 s, budget / 2)` from its sending to answer. One that answers
reads as "did not settle in the page", with the number of polls that answered pending; one that does
not is a stall, however late it was sent. Unit tests pin both: polls back to back (failed with the
threshold at zero), and a poll sent 15 ms before the end that never answers (failed without the
wait).

[#4307](https://github.com/lushly-dev/afd/issues/4307): no change beyond #4482's. Neither it nor
the other two has recurred in the last 100 loam-desktop runs, from 2026-12-06T21:28Z, with no rerun
attempts among them.

Verified 2026-12-07 on Linux, Node 26: the kernel's full suite; `limits.test.ts`;
`src/apps/` (455 tests); the desktop's `harness-sync.test.ts` (19); the desktop and kernel
typechecks. The WebDriver suite was not run here (no tauri-driver or built app); the pull request's
`Desktop on Linux` job runs it.
