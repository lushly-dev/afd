---
"lushly-botcore": minor
---

### Added

- **Botcore's token store keeps scoped tokens** (lushly-dev/afd#4365). `TokenStore.issue` takes an optional `scope` (`repo`, `branch`, `kind`, `issuer`) and `expires_at`, and `TokenRecord` carries both. A lapsed token is not active, and neither is a token whose stored scope or expiry this version cannot read: a scope is never widened by being misread. `botcore.host_http.current_token()` gives a served command the verified token behind its call, over HTTP calls, uploads and MCP.
- **The factory gateway issues writer tokens, one per cell or session, bound to one branch** (lushly-dev/afd#4365).
  - **Issuing.** `writer-issue` on the foreman route issues a cell's writer, and on the session route the session's own. The writer's machine is the issuer's. Only the maker of the branch's live claim issues for it (`NOT_HOLDER`), and only the issuer replaces an active writer (`WRITER_ACTIVE`).
  - **Revoking and listing.** `writer-revoke` and `writer-list` serve the foreman, the session, the lane and the owner, by route.
  - **What a writer can write.** A writer's `review-record`, `branch-push`, inbox `ref-publish` and `evidence-publish` are bound to its branch (`WRONG_BRANCH`), and a writer cannot claim, issue or delete a ref. A token with any other scope is refused on every command and upload (`SCOPE_UNREADABLE`), never read as unscoped. `review-record` keeps the writer and refuses to replace a record that another branch's writer made (`RECORD_NOT_YOURS`), and `review-get` returns `writer` and `branch`. For a claim, a writer acts as its issuer.
  - **The new checks are off.** The gateway setting `writers.required`, off by default, refuses a review from a cell or session token that is not a writer. It also publishes `factory/review` as failure for a record no writer made. With it off, every caller that works today is unchanged.
