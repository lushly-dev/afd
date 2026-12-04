# Mail's private files on Windows, and P5-A9 there (#3575)

- Date: 2026-12-04
- Area: the mail engine (`plugins/mail/engine`), the desktop suite and `loam-desktop.yml`, after phase 5's exit
- Pull request: [#4116](https://github.com/lushly-dev/afd/pull/4116)

[#3575](https://github.com/lushly-dev/afd/issues/3575) had two halves.

- **Taint per mail account (phase 5's 5.3)** was already settled: the owner chose per-account agent limits in mail's
  engine on 2026-11-23 (mail's M36), and step F4 built them. No code changed. 5.3 and the follow-up rows now say so.
- **Owner-only files on Windows.** The engine's private files were private on Unix alone, so `mail-token-create --out`
  and `loam-mail test-world` were refused on Windows and P5-A9 ran on Linux alone.

What was built:

- **`loam_mail_windows`** (`plugins/mail/engine/windows`), a small crate for the Windows calls, since the engine forbids
  `unsafe`. A new file or directory has the person as its owner and one access entry, theirs, from the moment it exists;
  no `icacls` is started and there is no moment when it is open. A directory's entry is inherited, so what SQLite and the
  index make in it is private too. A drive that keeps no access lists is refused.
- **The engine** makes every private file through `home.rs`'s helpers, the same on each platform, and a data directory
  found open to others is closed when the store opens, with everything in it: Windows lets a user open a file they may
  read below a directory they may not list. Each list is read and changed on one open handle, links are refused, and a
  stop midway is gone on from at the next start. A directory that is open to others and holds files but no store is
  refused, since `LOAM_MAIL_HOME` then names something else's. `--out` and `test-world` work on Windows.
- **On every platform,** opening an attachment again puts a new file in the old one's place, and `test-world` refuses an
  `--out` that already holds `secrets.json`.
- **`Desktop on Windows`** tests that crate and the engine's owner-only and `test-world` tests, builds the engine's test
  build and runs `test/mail.test.ts`. The exit check's P5-A9 row now needs both desktop jobs.

Verified: `loam-desktop.yml` run [47339772112](https://github.com/lushly-dev/afd/actions/runs/47339772112), by hand on
the branch at `f11a1d37c`. On Windows the crate's 11 tests, the engine's tests of its private files and P5-A9's seven
passed. An earlier run failed on a defect no reading had found: Windows does not hold a directory's name for a handle
that may not read it, so a directory could be renamed while what it holds was being closed.

Left: the engine keeps accounts' sign-ins in the macOS keychain alone, so a release build still cannot add an account on
Windows or Linux (the plugin's section 14).
