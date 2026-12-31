# Record the URL scope before the first call

- Date: 2026-12-28
- Area: every other area
- Pull request: [#6449](https://github.com/lushly-dev/afd/pull/6449) for [#6412](https://github.com/lushly-dev/afd/issues/6412)

Stage A records a changed, accessible URL scope before the kernel answers a call. Stage B checks the app and restores the prior scope on refusal. An absent scope or a refused project leaves the record alone.

On 2026-12-28 the kernel Vitest reproduction diverged at `document-open` on `3bbd09253`. It now replays with no differences, as does a journal saved on that commit. The chrome URL units, Chromium scope session and URL suites and the web budget passed. After the December 31 release check, first paint measured 102,736 bytes gzipped against the 103,400 bytes the owner approved for #6412 and #6437 together (D280).
