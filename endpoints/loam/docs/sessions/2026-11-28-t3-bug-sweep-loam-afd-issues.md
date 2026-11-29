# A sign-in on the page loads the app surfaces, and browser flakes name their cause (#3110, #3109)

- Date: 2026-11-28
- Area: phase 3, identity
- Pull request: [#3174](https://github.com/lushly-dev/afd/pull/3174), on `t3/bug-sweep-loam-afd-issues`, for [#3110](https://github.com/lushly-dev/afd/issues/3110) and [#3109](https://github.com/lushly-dev/afd/issues/3109)

#3110: a `provider` shell that boots signed out lists no app, so stage B loads no app surfaces.
A sign-in on the page re-read the session, the persona and the rail, but never the surfaces, so
a native editor's frame failed `APP_RUNTIME_UNAVAILABLE` after `SURFACES_WAIT_MS`. A person meets
it too: a password or passkey sign-in in the dialog does not reload. After a change of person's rail re-read, the shell
now loads and starts the surfaces when stage B has ended, none are loaded and the list holds an
app (`#appsListed`; `start()` runs once and prepares what it missed). The Chromium test
`documents/provider-sign-in.test.ts` failed before the fix (the surfaces never loaded) and passes
after it.

#3109: not reproduced. Two causes are plausible. The test server answered 404 for any read
error, so a file that is there but briefly locked on a loaded Windows host would read as a
missing chunk ("Failed to fetch dynamically imported module"). Or a navigation aborts a chunk
still loading. `serveDirectory` now answers 404 only for a missing file, retries the transient
read errors for up to a second, and answers 500 with the error code, logged. Every page
`openPage` opens inside a test prints, when that test fails, its errors in full and each request
that failed or was answered 400 or over. The next occurrence names its cause, so #3109 stays open
until one does.

Verified 2026-11-28 on Hero: `documents/`, `identity/`, `scope/`, `shell.test.ts` and
`boot.test.ts` in `vitest.browser.config.ts` passed (318 of 318), and a throwaway failing test
printed its page's 404. The other three issues of the sweep (#2255, #3087, #3053) were held by
`t3/loam-bug-sweep-3053-3087-2255` and were left to it.
