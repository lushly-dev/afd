# Phase 5 follow-up #3576: page-load stream test and live keychain checks

- Date: 2026-12-03
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#3974](https://github.com/lushly-dev/afd/pull/3974), on `t3/loam-host-planned-batch`

This session took the planned batch #3833, #3831, #3830, #3827 and #3576. The Loam epic's
session already had #3833 in verify on `lush/loam-3833-readboot-host`, with the owner's approval
to take #3830, #3831 and #3827 after it, so this branch closes #3576 alone.

- **Windows handle check:** already on `main`. `handle_owner_only` checks the security
  descriptor with `GetSecurityInfo` on the open handle, with no PowerShell, since
  [#1953](https://github.com/lushly-dev/afd/pull/1953) (2026-11-22), before the issue was filed
  from a stale follow-up row.
- **`on_page_load`:** the `Started` branch's stream handling is now `models::page_load_started`,
  which silences the leaving page's streams before it returns and returns the future that
  cancels them; `lib.rs` spawns it. A new test holds a provider's stream open, has it write a
  chunk after the page load starts and before the cancel runs, and checks that no event arrives,
  that the slot is freed and that the provider sees its connection closed. A desktop-suite case
  (P5-A3, `test/models.test.ts`) reloads the page with a stream held open and checks the provider's
  connection closes with no `model_cancel`, so the `on_page_load` call itself is proved.
- **Keychains and the terminal:** `loam-cli`'s `test:live` (`src/copilot-key.live.test.ts`,
  outside the default suite) writes and replaces a key through the platform's own tool and reads
  it back, and reads a key at a pseudo-terminal from Python's `pty`, checking nothing is echoed,
  backspace and Ctrl+C. The desktop workflow runs it on macOS and on Linux, there inside a D-Bus
  session with an unlocked gnome-keyring, beside the Rust keychain tests with
  `LOAM_REQUIRE_SECRET_SERVICE` set so the live round-trip fails instead of skipping.

Verified 2026-12-03 on Linux: the raw-mode cases pass and fail with raw mode disabled in the
build; the keychain case fails here as it should, with no `secret-tool`. The desktop crate does
not build on this machine (no `libdbus-1-dev`), so the Rust test, the desktop-suite case and the
keychain steps are proved by the pull request's desktop jobs. Both reviewers found the Rust test's
late chunk sized 19 bytes for 20, which would have failed it on correct code; it is fixed.
