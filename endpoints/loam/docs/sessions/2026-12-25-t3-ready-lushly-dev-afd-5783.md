# A person's id and name are held to a length where the provider gives them

- Date: 2026-12-25
- Area: phase 3, identity
- Pull request: [#5865](https://github.com/lushly-dev/afd/pull/5865), on `t3/ready-lushly-dev-afd-5783`

Loam took a person's id and name from the sign-in provider as they were
([#5783](https://github.com/lushly-dev/afd/issues/5783)). Both now have a length
([3.2](../phases/3-identity/spec.md#32-who-is-who)), held once on the server and once in the page, and in no command.

- **An id over 256 characters is refused, never shortened.** A sign-in answers `PERSON_ID_TOO_LONG` with what to do, by
  a passkey, a password or single sign-on, which returns to the page it was started from, and that page says it, as it now does any other refusal. Someone already signed in with one is signed out on their next request and
  told why when they sign in again. Nothing of theirs is deleted. Others no longer see them in `member-list`, whose
  total still counts them, nor an agent they connected.
- **What the refusal must not leave behind.** An owner who cannot sign in is not counted as the owner a workspace keeps,
  so the last one who can may not leave. Recovery refuses before it changes a password. An app connected by such a person
  is told its grant is over. A refused single sign-on never connects an app as whoever was signed in before.
- **A name is its first 200 characters**, never half of one, in every answer. What the provider stored is unchanged.
- **A replay goes on past `member-list`** for a team with a name of 200,000 control characters, whose entry was over the
  journal's 1 MiB.
- **Left:** `project-work-list` ([#5769](https://github.com/lushly-dev/afd/issues/5769)) is not on `main`, so the issue
  stays open for its own shortening of names.

Verified on 2026-12-25 on Linux by `packages/identity/src/person-read.test.ts`, against a real provider in the test's
process, and `oauth.test.ts` beside it; `packages/web/src/person-read.test.ts`, against a provider that holds to neither;
and, in Chromium, `packages/web/test/browser/identity/account.test.ts` and `oauth.test.ts`. First paint is 88 gzip bytes
larger, and no size limit is raised.
