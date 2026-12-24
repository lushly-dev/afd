# An agent's refusal names only what it sent

- Date: 2026-12-24
- Area: phase 2, scope and documents
- Pull request: [#5782](https://github.com/lushly-dev/afd/pull/5782), on `t3/loam-scope-refusal-words`

When an agent names a document or a record outside its call's scope, the refusal holds only what the agent sent
([scope's 3.5](../phases/2-scope-projects/spec.md#35-a-resource-in-another-project) and
[documents' 4.2](../phases/2-documents/spec.md)).

- **`SCOPE_MISMATCH`** gives the document's id or the record's key and says it is in another scope. For a document it
  points to `document-get`, which meets the rule of the document's own project; for a record, to `project-list` and the
  workspace.
- **`DOCUMENT_TRASHED` and `PROJECT_ARCHIVED`**, for a document outside the scope, give no title and no project.
  `PROJECT_ARCHIVED` for a project the agent named as a target repeats the name or id it sent.
- **A person** still reads the title, the project and the `scope-set` that reaches it.
- **Room in the `late` chunk:** `late/tasks.ts` shares two blocks it repeated, with no change in what a task command
  answers.

Verified on 2026-12-24 on Linux by `packages/kernel/src/documents/documents.test.ts`,
`packages/kernel/src/apps/surface-port.test.ts`, `packages/kernel/src/mcp-scope.test.ts`,
`packages/kernel/src/late/shell-preflight.test.ts` and, in Chromium, `packages/web/test/browser/scope/session.test.ts`. No
size limit is raised.
