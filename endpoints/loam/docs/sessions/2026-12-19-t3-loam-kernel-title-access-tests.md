# Test palette titles after restricted access is revoked

- Date: 2026-12-19
- Area: every other area
- Branch: `t3/loam-kernel-title-access-tests` (Closes
  [#5439](https://github.com/lushly-dev/afd/issues/5439))

Tests only. Two kernel tests in `identity/agent-members.test.ts` cover the palette's existing
title-only document rows once the index is built. Each test writes a title in Atlas and one in Vault,
which is restricted. The first search builds the index. The revocation itself, and every later
search that is answered, must read the document table zero times, so nothing builds the index
again.

- **A member leaves while signed in:** Bea leaves Vault (D110) and stays signed in. Her searches,
  across projects and with `kind: 'document'`, no longer include Vault's title. `document-list` for
  Vault, named by id or slug or as the call's scope, returns the same `PROJECT_NOT_FOUND` as a
  missing project. With `project: 'all'`, the list leaves the title out. Olu, still a member, runs
  the same searches and sees the title. Cy, never a member, does not.
- **An agent member is withdrawn:** an agent that could read Vault, and saw the title while active,
  is withdrawn by its sponsor. Its `palette-search` and `document-list` calls get the inactive
  actor's existing refusal, `PROJECT_NOT_FOUND` with no data. Bea and a second agent with the same
  access still see the title.
- **Left alone:** the index, access, search and product code. Content search stays deferred
  ([#879](https://github.com/lushly-dev/afd/issues/879)). No test showed a title to an actor who
  had lost access.

Verified on 2026-12-19: the kernel's `agent-members.test.ts` passed (61 tests), as did its
`tsc -p tsconfig.typecheck.json`. Each new test failed under a matching mutation, both since
restored. Removing the query-time `scope.allows` filter in `documents/palette-documents.ts` failed
the member test. Dropping the agent status check in `scope/access.ts`'s `decideAccess` failed the
agent test. A read of the document table injected during each revocation failed that test.
