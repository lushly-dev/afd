# Phase 8 specification draft and blocked Loam issue triage

- Date: 2026-12-12
- Area: phase 8, guides and the first consumer
- Branch: `t3/loam-phase-eight-spec` (based on `origin/main` at `819893c2`)

Drafted the phase 8 specification at `endpoints/loam/docs/phases/8-guides/spec.md` now that phase 7
exited on 2026-12-09, and audited every open `blocked` issue under `#1541`, `#3082`, `#3396` and
`area:loam`.

What changed:
- Wrote `endpoints/loam/docs/phases/8-guides/spec.md` settling the three items architecture section 9
  requires for phase 8: guide structure (`endpoints/loam/docs/guides/` with four generated reference
  pages, `guide-walk`, `quickstart-builder` browser proof and two newcomer trials), shell-emitted
  skills (`use-loam` plus deployer-installed apps' `<plugin.id>/<skill-name>` via AFD's
  `io.modelcontextprotocol/skills` on hosted `<base>mcp` and a browser-safe
  `@lushly-dev/afd-server/direct-skills` subpath for desktop `loam-inbound`, with `skills-index.json`,
  `lstat` symlink rejection, closed-schema updates, and artifacts/remote mounts excluded), and the
  first consumer's complete generic-needs ledger (L1–L8, N1–N6, D130–D239) plus managed-mode
  `.loam-plugin` proof with Mail and a second app-only `.loam-plugin` (`P8-C1`, `P8-C2`), alongside
  `loam app new` v5 worker and document-type scaffolds and five owner questions (`Q1` to `Q5`).
- Revised the specification after two-model independent review: Gemini 4 Neon (`high`, pass 1: 8
  blockers and 9 improvements; first focused re-check: 2 blockers and 2 improvements; final focused
  re-check on tree `5bd73198`: 1 security blocker and 1 contract improvement) and GPT-6.2 Astra
  (`high`, cross-provider stand-in for Claude Opus 5.5 whose weekly rate limit was reached: 11
  blockers and 7 improvements, 2 overlapping Neon's first re-check). All findings were resolved in
  the revised draft: hosted skill files moved outside `<data>/public/site/` into `<data>/skills/`;
  AFD `createMcpHandler` / `resources.ts`'s shared `guarded(...)` wrapper gains an `authorize` hook
  covering all six `skills/*` and `resources/*` handlers (including `resources/templates/list`),
  wired in `loam-host` to check live `connectionOf` and `membershipOf` directly without minting a
  principal; host-generated `skills-index.json` with webview `{ maxBytes }` validation; pre-copy
  `lstat` symlink refusal, fatal UTF-8 and frontmatter validation; v4/v5 `host.skills` schemas,
  `check-projection.ts` and `DesktopState.skillsEmit`; silent copilot injection removed; managed
  Mail `P8-C1` clean-env `test-doubles` fixture contract; per-kind `P8-G1` checks; builder-alone
  Trial B; `WORKFLOWS` required/skipped rules for `--phase 8`; and the generic-needs ledger
  recorded directly in `STATUS.md`.
- Updated `endpoints/loam/docs/STATUS.md` Overview, Phases table, Phase detail (step lines 1–6 and
  generic-needs ledger), and Session log areas, recorded owner approval of Q1–Q5 as `(a)` in
  `endpoints/loam/docs/decisions.md` (D240 to D243), added the four approved terms to
  `endpoints/loam/docs/architecture.md#12-glossary`, opened Phase 8 epic `#4986` under `#1541`, and
  shipped the approved specification in PR `#4985`.

Triage audit (read-only on `/session` route per `triage-issues`):
- Audited all 16 open `area:loam` + `blocked` issues plus `#2775` (under `#3082`), `#4107` and
  `#3829`. Twelve label updates were validated with `node scripts/issue-labels.mjs check --labels ...
  --author Falkicon` and handed to the foreman/owner gateway route: nine unblocked to
  `status:planned` (`#4185`, `#1120`, `#3371`, `#2101`, `#2774`, `#1208`, `#2103`, `#851`, `#4107`),
  two stripped of stale `blocked` while staying `needs:decision` for `Falkicon` (`#889`, `#3104`),
  and `#3829` corrected from `status:deferred,needs:approach` to `status:deferred,needs:decision`
  assigned to `Falkicon`. Six remain genuinely `blocked` (`#2093`, `#2773`, `#2775`, `#3573`,
  `#3826`, `#3839`), plus `#2006` whose blocker `#1208` should be named explicitly.
