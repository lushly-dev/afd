# An ignored path of diffJournals stays inside its copy (#6340)

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6340`, closes [#6340](https://github.com/lushly-dev/afd/issues/6340)

`stripPaths` in `kernel/src/testing-diff.ts` walked an ignored path through whatever each key answered, inherited or
not, so `ignore: ['__proto__.toString']` left the JSON copy and deleted `Object.prototype.toString`. It now follows and
deletes own keys only (`Object.hasOwn`). The paths come from the test that calls `diffJournals`, never from a person or
an app.

Verified on 2026-12-28 by a new case in `kernel/src/testing.test.ts`, seen failing before the fix, which puts
`Object.prototype.toString` back before it asserts. The CodeQL alert to watch (`js/prototype-polluting-assignment`) is
463: it replaced alert 54, which #6339 closed by moving the function to this file. It should close when `main` is next
analysed.
