# Hello's undo of a repeat greeting keeps the visitor

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5736`, for [#5736](https://github.com/lushly-dev/afd/issues/5736)

`hello-greet` always offered `hello-forget` as its undo, so undoing a second greeting took the visitor out of the guest
book and lost the time of the first.

- **A first greeting is still undone by `hello-forget`.**
- **A repeat greeting is undone by `hello-greet` with the earlier greeting's `at`**, a new optional input, as
  `tasks-rename` undoes itself. `null` stands for a greeting stored without the `clock` grant.

Verified on 2026-12-25 on Linux by `apps/hello/test/repeat-greeting-undo.test.ts` and the rest of the app's unit suite.
