#!/usr/bin/env node
/**
 * budget: the bundle budget of Loam's web host (phase 0 specification, 8.1).
 *
 *   pnpm -F @lushly-dev/loam-web budget [--json]
 *
 * Builds the shell with Vite in production mode and measures what the empty shell loads before
 * first paint: `index.html`'s entry and every chunk it imports statically (a chunk imported
 * dynamically loads later). It also builds `@lushly-dev/loam-kernel` alone, minified with its
 * dependencies, as Vite bundles it for the browser. What loads later has rows of its own (phase 2
 * specification, 2.4): the kernel's late commands, its `src/apps/` with the readers and validators and
 * classic Zod, the chrome's surfaces, its view host and the console. Each is a static closure, charged
 * what a page has not loaded by then. Hello's and tally's bundles are recorded and not limited. It fails
 * when a measure is over its ceiling, when first paint holds classic Zod or `toJSONSchema`, or when it holds
 * a chunk of stage B: `late`, `apps`, the readers, `surfaces`, `url-sync` (phase 2 specification, 2.2). That first
 * paint is the same for every deployment. `dist/` is rebuilt, so run it after `build` or in its place. It runs
 * `ceiling-raises.mjs` on its measurements, which, once D115 has ended (D161), fails a ceiling raised without its
 * amendment, and holds a planned headroom raise to what this build measures (#4669).
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { runCeilingRaiseCheck } from './ceiling-raises.mjs';
import { narrowZodFromJsonSchema, zodJitlessByDefault } from './narrow-zod.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The ceilings, in bytes. A row's trailing comment, where it has one, names its latest raises, and a raise under D115 until it
 * ends (2026-11-30) goes there; the older dated history is in `budget-history.md` beside this script. After D115 a raise is
 * recorded in `ceiling-amendments.mjs` (D161), which `ceiling-raises.mjs` checks.
 */
export const CEILINGS = Object.freeze({
	jsMinified: 333_880, // #4668: tighten first-paint ceiling to current main measurement + 2% (already well under pre-headroom after #4841), 374,050 → 333,880, measured 327,325 (10.8% under pre-headroom 366,815). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 366,815 → 374,050, measured 366,713. After D115 (D161): phase 7 step 8's `surface` field and shell command names, 366,600 → 366,815, measured 366,713; phase 7 step 6's worker apps and previews, 366,500 → 366,600, measured 366,503. D115: shell keys (348,039, 5ade6c0f4); #2645 (348,354, 871c1a98a); step 10's 9.1; its 9.2, 348,711; #2846's journal seams, 349,276 (55548acc8); #2675's idempotency keys, 352,572 (7f994c7e4); #2786's sign-on URL cut, 353,363; #2890's per-dispatch journal sources, 355,499 with #2786 merged (5d9fcf79f); #2883's switcher press, 353,241 before #2786, and 356,008 beside #2890; #3093's engine off-tape step for `secret` commands, 356,948 with `main` at `a19b708e1` merged (c232c84d6); #2612's structured engine error recoveries and #1927's contract helpers, 357,747 (ef6d0b0b7); phase 5 step 11a rebased onto #3174 (`5eb5a944a`), 358,219. #3215's create-only batch `POST` in local-db's memory and IndexedDB adapters, 358,634 (`290311c32`); phase 5 step 12 `readBoot` `hasPacks` flag, `UNJOURNALED_COMMANDS` `pack-list`/`pack-get`, and stage-B pack trigger (measured 359,145); phase 5 step 14 `run-settle`/`run-list`/`run-get` combined (measured 359,156); #3109 `palette-loader` retry clearing and `shell.ts` idle/unload guards (359,500 → 360,200, measured 359,699). #660's blind-write IndexedDB batch and view-state's batched flush (360,200 → 361,300, measured 360,821). #3129's `high-contrast-dark` blocks in `loam-theme.css`, which first paint carries as text, 359,427 to 361,982 against `main` at `accbe180a`; with `main` at `41b3298c0` (#660 in), 361,300 → 364,000, measured 363,435. Phase 6 step 11d's hook for the desktop's store file (10.5): `desktop-store`'s dynamic import, `ready` shared with it, the store's notice and the bindings first paint exports to it (measured 364,167 with `main` at `16ce99a33` merged, over its 364,000); with #3403/#3399, 364,600 → 366,000, measured 365,153; #1745's one canonical JSON in the journal, 366,430 (365,984 on `main` at `ab1ca2993`), amended under the owner's growth rule in `ceiling-amendments.mjs`.
	jsGzip: 103_400, // #6412 and #6437 (D280): record the URL scope at boot, 102,330 → 103,400, measured 102,736 for #6412. #4668: tighten first-paint ceiling to current main measurement + 2% (already well under pre-headroom after #4841), 112,170 → 102,330, measured 100,318 (8.9% under pre-headroom 110,070). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 110,070 → 112,170, measured 109,966. After D115 (D161): phase 7 step 8's `surface` field and shell command names, 109,950 → 110,070, measured 109,966; phase 7 step 6's worker apps and previews, 109,900 → 109,950, measured 109,904. D115: local workspace export and shell key commands (103,742 on 5ade6c0f4); #2846's journal seams, 104,017 to 104,223 (55548acc8); #2675's idempotency keys, 105,362 (7f994c7e4); #2890's per-dispatch journal sources, 106,217 (a6c86277e); #2883, #2727 and #2843, 105,757 beside #2786; #3093's engine off-tape step, 106,876 (c232c84d6); #2612's structured engine error recoveries and #1927's contract helpers, 107,125 (ef6d0b0b7); phase 5 step 12 + step 14 combined `UNJOURNALED_COMMANDS` & `BOOT_ONLY` `run-settle` (measured 107,609). #660's blind-write IndexedDB batch and view-state's batched flush (107,800 → 108,500, measured 108,134). #3129's `high-contrast-dark` blocks, 107,690 to 108,070 against `main` at `accbe180a`; with `main` at `41b3298c0` (#660 in), 108,500 → 108,900, measured 108,526. Phase 6 step 11d's hook for the desktop's store file (10.5), 108,752 with `main` at `16ce99a33` merged; with #3403/#3399, 108,900 → 109,600, measured 109,084. #2437's scoped definitions in Violet's define modules (109,600 → 109,700, measured 109,629; phase 6 specification, 14.5). #1745's one canonical JSON in the journal, 109,829 (109,662 on `main` at `ab1ca2993`), amended under the owner's growth rule in `ceiling-amendments.mjs`.
	cssMinified: 15_000, // D115: #3129's `high-contrast-dark` blocks in `loam-theme.css`, 11,780 to 14,238 against `main` at `accbe180a`.
	fontsBytes: 117_580, // Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 116,000 → 117,580, measured 115,268.
	kernelMinified: 178_070, // #4668: move late/hosted/internal exports (`SHELL_COMMAND_NAMES`, `trust-records` values, `APP_CALLABLE_SHELL_COMMANDS*`, and `overlays/store` via `TOAST_CAP`) off root `index.ts`, 182,590 → 178,070, measured 174,574 (2.5% under pre-headroom 179,110). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 179,110 → 182,590, measured 179,007. After D115 (D161): phase 7 step 11's eleven command names, the team server commands and the shell's, 178,755 → 179,110, measured 179,007 (spec 14.11); phase 7 step 8's `surface` context field, the console's call option and the step's shell command names, 178,500 → 178,755, measured 178,655; phase 7 step 7's `previewView`, `previewEnd` and `section-open`'s `builder`, 178,400 → 178,500, measured 178,413; phase 7 step 6's copy routing and preview seams, 178,300 → 178,400, measured 178,325. D115: #2675's idempotency keys through the direct registry (164,943, 7f994c7e4); #2786's sign-on URL cut, 165,516; #2890's per-dispatch journal sources (168,380 with #2786 merged, 5d9fcf79f; #2727's nested reads and recorded commands, 165,353 before #2786); #2784's command name in the shell's list, 168,789 to 168,810 (`main` at `f166dd38f`); #2781's `agent-member-withdraw`, 168,858 merged with acd726d0c; #3093's engine off-tape step through the direct registry, 170,039 (c232c84d6); #2612's structured engine error recoveries and #1927's contract helpers, 171,071 (ef6d0b0b7); #3140's canonical JSON in the journal's context digest and #3054's whole-millisecond approval times, 171,585 (7f7224619); phase 5 step 11b `copilot-delegate` shell command, delegated agent actor & live revocation hook; #3360's field-by-field actor copy in `withContextDefaults` (a getter-backed `id` kept), 172,320 (6637fa0a5); phase 5 step 16 input-dependent `trust-records.ts` predicates, expanded `SERVER_COMMANDS`/`ROUTED_WRITES`, and server-gated `registries.mcp`. Phase 5 step 17c1's server copilot principal, taint and A6 refusal (measured 175,380 with `main` at `4218c6dfc`, 2026-11-30); #3403 ordered view-state flushes and #3399 `pagehideSaves` getter (175,500 → 177,500, measured 176,540). #3833's `readBoot` `hosted` flag, so the kernel routes only when the projection names `hosted` (177,500 → 177,600, measured 177,511; phase 6 specification, 14.3). #1745's one canonical JSON in the journal, 178,231 (177,567 on `main` at `ab1ca2993`), amended under the owner's growth rule in `ceiling-amendments.mjs`.
	lateMinified: 233_000, // #6404: numbering New documents in the target project, 230,000 → 233,000, measured 230,624 (D278). After D115 (D161): #5633's trusted apps, 227,100 → 230,000, measured 227,987 (D251); After D115 (D161): Mail step F8c's MCP Tasks kernel commands (`task-start`/`-get`/`-list`/`-cancel`/`-settle`), store table and poller, 205,300 → 227,100, measured 222,641 (spec 14.24); After D115 (D161): #4358's `confirmation-list` in the shell's command lists, 205,100 → 205,300, measured 205,121 (D238); After D115 (D161): phase 7 step 16's automations' wiring and the gate's admission beside step 13's revocation, 204,830 → 205,100, measured 204,996 (spec 14.18). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 200,910 → 204,830, measured 200,808. After D115 (D161): phase 7 step 11's team wiring, the journals' team digests and the same names, 200,330 → 200,910, measured 200,809 (spec 14.11); phase 7 step 8's installs at boot, the autonomy settle after `app-publish` and `app-usage-get` at its call's scope, 200,100 → 200,330, measured 200,228; phase 7 step 7's `previewView` and `previewEnd`, 199,950 → 200,100, measured 200,034; phase 7 step 6's review fixes, 199,800 → 199,950, measured 199,850; D115: 150,050 (5ade6c0f4); step 10's 9.1–9.3 & #2719/#2784/#2781 to 173,280; phase 5 step 11a live card heldBy/declares, journal-wrappers group redaction and settle tracking, and cross-tab copilot.turn sync (measured 175,632); phase 5 step 12 agent pack runtime (`pack-list`/`pack-get`, scoped `projects`, pack palette replay parity, skills/specialists wiring; measured 184,025); phase 5 step 14 `run-*` bus projection, live unshare/archive/removal re-check, redaction & `limit-usage-get` runs accounting (combined measured 188,177); phase 5 step 16 `HOSTED_MCP_STEP16_COMMANDS`, `callOpener` MCP buckets, `personLabel` human-only server check, `withHost` routing version 2, `writerOf` agent attribution, and `trust-record-migrate` wiring (measured 190,944); #2104's shared virtual toast cap, `closeForNotice`, and `record:overlay` journal ordering (191,026 to 192,773 on `41b3298c0`); #3399 `pagehide-saves.ts` staging/drain and #3403 `personalWrites.orderedWrites` forwarding (193,300 → 198,500, measured 197,236); #3556 synchronous `localStorage` mirror for IndexedDB `pagehide` saves beside `main` at `083378d5dba3` (198,500 → 199,800, measured 198,998, 2026-11-30).
	lateDocumentsMinified: 14_190, // Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 13,800 → 14,060, measured 13,780; phase 7 step 15's kit branches of create, export, import and the trash (coordinator), 14,060 → 14,190, measured 14,154 (spec 14.15).
	lateEditorMinified: 18_300, // D115: #3087's clear naming its document, held for its person, 18,017.
	lateMenusMinified: 3_600, // After D115 (D161): menus specification (#6136, D245–D249, approved in #5197), new `late-menus` chunk (`menu-list`, `menu-run`), measured 3,427.
	lateIdentityMinified: 72_040, // Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 70,720 → 72,040, measured 70,619. After D115 (D161): phase 7 step 11's team commands in `HUMAN_COMMANDS` and `OWNER_COMMANDS`, 70,600 → 70,720, measured 70,619 (spec 14.11). D115: #2784 (`account-agent-update` and its refusals, against `main` at `2462564f`), 66,707 to 69,168; #2781's `agent-member-withdraw` and its one-at-a-time writes, 70,068 merged with acd726d0c.
	lateCopilotMinified: 141_100, // After D115 (D161): Mail step F8c's copilot task-command preflight, specialist tool filtering and `statusMessage` taint, 136,500 → 141,100, measured 138,336 (spec 14.24). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 133,900 → 136,500, measured 133,814. After D115 (D161, `ceiling-amendments.mjs`): phase 7 step 9's builder profile hooks, 132,500 → 133,900, measured 133,814 (spec 14.9); phase 7 step 6's preview ceilings in enforcement, 132,400 → 132,500, measured 132,445; #4181's labels on inbound results, 131,800 → 132,200, measured 132,050; #4363's app-written titles read through links, the palette and attachments, 132,200 → 132,400, measured 132,282. D115 (measured 50,487): phase 5 step 11a `copilot.turn.*` turn limits wiring; phase 5 step 11b specialists runtime, `copilot-delegate`, child ports, host exchange ledger, bidirectional taint, live revocation & adversarial trust hardening (measured 88,535); phase 5 step 14 durable `run` store, boot-only `run-settle`, retention/2,000 cap pruning, `run-list`/`run-get`/`run-share`/`run-stop`, zero-payload sanitization allowlist, scoped `agt_*` isolation & stop/startup/admission concurrency hardening (combined with step 12 measured 128,820). Phase 5 step 17c1's server copilot taint, session and A6 refusal in enforcement (measured 129,618, 2026-11-30). Phase 5 step 17c2's deferred server `sntf_*` handoff, turn-stop/`run-stop` withdrawal and cross-tab waiter wakeup (measured 131,250, 2026-11-30).
	lateSettingsMinified: 150_320, // #4668: shared settings schemas and command metadata, measured 147,369 plus 2% rounded up to 10. Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 150,200 → 153,180, measured 150,168. After D115 (D161): phase 7 step 6's review fixes, 150,100 → 150,200, measured 150,129; After D115 (D161): phase 7 step 6's grants and commands in a confirmation's record, 150,000 → 150,100, measured 150,018. D115 (measured 141,720): phase 5 step 11a `copilot.turn` owner section + `confirmation-group-act` with T40/D180 live TOCTOU guard and origin-bound replay; phase 5 step 12 `palette-run` two-step rendered pack prompt confirmation -> `copilot-message-send` with online/offline replay (measured 145,279); phase 5 step 14 `copilot.sessions` workspace retention section (combined measured 146,129); phase 5 step 16 server `sntf_*` confirmations, `runConfirmed` with pre-dispatch claim release, cross-tab Web Locks / shared-store `serial`, and `experiments.declaredDigest` (measured 148,718). Phase 5 step 17c1's copilot `cdkey` decline window and `sessionOfCall` (measured 149,560 with `main` at `4218c6dfc`, 2026-11-30).
	lateHostedMinified: 16_450, // After D115 (D161): phase 7 step 13's `app-revoke` after-answer hook in `route()`, the stale stop's `staleSince` stamp and its refusal on an oversized snapshot, 16,300 → 16,450, measured 16,346 (spec 14.16). D115: phase 5 step 16 scoped atomic phase 4 `trust-record-settle`, chunked one-time `migrateLocalFor`, routing-version gating (`hostedRoutingVersion: 2` / v1 replay parity), and `sntf_*` settlement observer (measured 12,828); phase 5 step 17c2 browser copilot routing to `api/copilot/call`, single-confirmation `RAISED` scope/input verification, explicit refresh status, approval-health ask tracking and v3 replay parity (measured 15,759, 2026-11-30).
	copilotPanelGzip: 72_800,
	copilotRuntimeAnthropicGzip: 120_000,
	copilotRuntimeOpenaiGzip: 120_000,
	rendererBootstrapMinified: 19_400, // #4858's seven worker-kit elements in the allow-list, and a dialog's `open` (phase 7 specification, 14.25), 17,290 → 19,400, measured 19,140. Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 17,000 → 17,290, measured 16,944. After D115 (D161): phase 7's new row, 14.2's 8,000 from a prototype before D202; step 2 measured 16,231 (its 14.4), and 16,942 with its review's fixes.
	rendererKitGzip: 41_400, // #4858's seven worker-kit elements (phase 7 specification, 14.25), 36,000 → 41,400, measured 40,607. Phase 7's new row (14.2), measured 33,526 by step 2.
	authMinified: 74_600, // Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 73,200 → 74,600, measured 73,130.
	signInMinified: 12_300,
	accountMenuMinified: 6_000,
	accountMinified: 54_590, // Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 53,600 → 54,590, measured 53,510. After D115 (D161): phase 7 step 6's review fixes, 53,500 → 53,600, measured 53,510; D115: phase 5 step 10's 9.2 (the SDK's events): 40,241 to 40,951; #2784 (the agents tab's access dialog, against `main` at `2462564f`), 40,951 to 44,407; 44,467 with `main` at `f166dd38f` merged; 44,621 with the refused-save focus fix; #2781's Withdraw on the sponsor's row, 45,105 merged with acd726d0c; #2783's personas tab, 48,867 merged with 11ef07b83; #3017's avatar, defaults and emphasis fields, 48,867 to 51,825 against `main` at `9681fcce`; #3017's look (the personas form's columns, main's landing hidden under the section), 51,825 to 53,068 against `main` at `d88bd5e2`.
	urlMinified: 6_650, // #4668: six section imports read their export off the module, so Vite skips its destructuring preload wrapper, measured 6,514 plus 2% rounded up to 10. Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 6,900 → 7,010, measured 6,864.
	appsMinified: 529_740, // After D115 (D161): #4358's `confirmation-list` in the app port's callable list, 529,640 → 529,740, measured 529,677 (D238); After D115 (D161): phase 7 step 13's stop of a running install, loaded stopped with no worker, its port reading the stop at each call, 528,680 → 529,640, measured 529,533 (spec 14.16); phase 7 step 12's `checkArtifactInstall` refusing an instance another artifact holds, 528,570 → 528,680, measured 528,578 (spec 14.14); phase 7 step 14's manifest validator for kit document types and `ui.automations`, and the app event port, 523,000 → 528,570, measured 528,473 (spec 14.13). D115: phase 5 step 10's 9.1–9.3, #2846 to 481,004; phase 5 step 11a manifest v4 `agents[]` validator, `agentRules`, and `app-get` `specialists` (measured 496,855); phase 5 step 11b pre-compiled specialist `input_schema` validators (measured 498,361); phase 5 step 13a plain-MCP `tools/list` fallback, `MOUNT_PLAIN_MCP_WHOLE_ONLY`, and `ui://` view discovery; phase 5 step 12 `projection.v5.json` validator (`manifestSha256` + reserved `packs`), `readPackManifest` (visited-set `$ref` + reserved `mountedInstance`), and lazy stage-B raw-byte `loadPackManifests`.
	refusalsMinified: 21_400, // #3143: the manifest's and projection's refusal mapping, loaded only on a refusal (measured 19,489).
	surfacesMinified: 107_510, // Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 105,400 → 107,510, measured 105,398. After D115 (D161): phase 7 step 6's review fixes, 105,300 → 105,400, measured 105,311; #2755 (D174's floor): 103,036 at `7d0135d8`; phase 5 step 10's 9.2 to 103,680, raised; D115: its mounted-ui slot (#2719), 104,121 to 104,299; #2104's unified toast-region hover/focus timer hold and inbox re-read, 104,479 to 105,026.
	viewMinified: 31_290, // #4668: shared worker import and broker messages, 30,670 plus 2% rounded up to ten. Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 31,050 → 31,620, measured 30,991. After D115 (D161): phase 7 step 6's review fixes, 30,900 → 31,050, measured 30,991; After D115 (D161): phase 7 step 6's worker view and handler-worker seams, 30,100 → 30,900, measured 30,797.
	workerMinified: 4_400, // After D115 (D161): phase 7 step 6's new row, the chrome's `worker` chunk, measured 4,181.
	consoleMinified: 130_000, // D115: phase 5 step 13a console complete — depth-3 nested objects, array add/remove/reorder + keyboard focus/defaults, `oneOf`/`anyOf`, JSON fallback with best-effort preservation, history & activity, capabilities/specialists/`ui://` views, and persistent confirmation/status live regions (measured 127,782).
	inboundMinified: 46_110, // Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 45,200 → 46,110, measured 45,197. After D115 (D161): #4181's labels on inbound results, 44,700 → 45,200, measured 45,038. D115: #2675's idempotency keys in the router and engine (43,977, 7f994c7e4). After D115 (D161, `ceiling-amendments.mjs`): #3430's opaque 128-bit trace ids in afd-core and afd-server, 44,300 → 44,700, measured 44,508.
	inboundSkillsMinified: 119_260, // After D115 (D161): phase 8 step 3b's desktop lazy `inbound-skills` chunk (`@lushly-dev/afd-server/direct-skills` + `use-loam`), new, measured 116,919 (phase 8 spec 7.1).
	desktopStoreMinified: 11_600, // #4668: measured 11,369 on 569ebcbc6, below the 11,385 target. Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 11,500 → 11,720, measured 11,489. D115: phase 6 step 11d's new row (10.5), measured 8,962; 9,325 with `main` at `16ce99a33` merged; step 11e's boot, its fallback and notices, 11,196; #3551's refusal notice and answer check, 11,494 with `main` at `e8b7a508e` merged (76 bytes over `main` at `46bcd57d9`).
	desktopMoveMinified: 7_000, // D115: phase 6 step 11e's new row (10.5), the move from IndexedDB, measured 6,614 with its review's exclusive, verified drop and synchronous SHA-256.
	mountMinified: 238_268,
	switcherMinified: 12_100,
	switcherColdMinified: 45_900, // After D115 (D161): FAST-AF #4815 / #4825 `fast-element` Set notifier and two-pass repeat recycling, 45,163 → 45,900, measured 45,408 (owner, D236; phase 7 specification, 14.23).
	tooltipMinified: 3_490,
	sectionsMinified: 52_100,
	editorMinified: 42_620, // D115: #3074's view drafts kept with no `moveBefore` (group order, take-back), 37,571; #3087's owed clears by document and person, 37,941; #3157's editors held for their person, 40,652; #3399's `pagehide` editor staging and `pageshow`/live-save clearing (41,000 → 42,500, measured 41,911). After D115 (D161): phase 7 step 15's kit editors' way in (coordinator), 42,500 → 42,620, measured 42,540 (spec 14.15).
	documentsMinified: 74_300, // After D115 (D161): #6725 `violet-tree` programmatic collapse Tab-stop recovery and disabled-branch arrow guards, 73,980 → 74,300, measured 74,221 (owner, D282; documents specification, 12.3). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 73,000 → 73,980, measured 72,520.
	newMinified: 17_950, // After D115 (D161): violet-elements' Controls phase C5 (#4226), `violet-menu`'s `open-change` reasons, 17,610 → 17,950, measured 17,768 (owner, D235; phase 7 specification, 14.22). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 17,366 → 17,610, measured 17,261.
	embedMinified: 7_000, // D115: phase 5 step 10's 9.3 (ResourceLinkV2's links): 6,334 to 6,838.
	batchReviewMinified: 55_910, // After D115 (D161): Mail step F9a's `loam-batch-review` kit chunk, new, measured 54,811 (spec 14.20).
	settingsMinified: 56_650, // After D115 (D161): #5633's Trusted apps switches, 55,770 → 56,650, measured 56,090 (D251); Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 54,700 → 55,770, measured 54,671. D115: shell autonomy rules and storage status (53,660 on 5ade6c0f4); #2843's add-rule draft, 54,198.
	editorMoveMinified: 7_100, // D115: #3074's move back held until done, a full area's tab held, 6,772.
	overlaysMinified: 12_200, // D115: phase 5 step 10's 9.3 (ResourceLinkV2's links): 11,304 to 11,808.
	inboxMinified: 13_400, // #4668: reuse the pending state, whole confirmation and cut description per notice, 13,550 → 13,400, measured 13,135. Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 13,400 → 13,550, measured 13,276. D115: #2801's cut preview, shown whole before Confirm: 12,366 to 13,076.
	builderMinified: 22_400, // After D115 (D161): phase 8 step 6's Publish form in the builder's stage (Trial B), 21,130 → 22,400, measured 22,170 (D250, phase 8 specification, 7.2). #4668: compact constructable stylesheet literals in `builder.ts`, 22,030 → 21,130, measured 20,713 (4.5% under pre-headroom 21,690). Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 21,690 → 22,030, measured 21,589. After D115 (D161): phase 7 step 11's Team apps and the Team view's load, 21,330 → 21,690, measured 21,589 (spec 14.11); phase 7 step 9's "Ask the builder to fix", 20,800 → 21,330, measured 21,262 (spec 14.9); step 7's builder section, new, measured 20,398 (spec 14.7).
	copilotBuilderMinified: 22_820, // #4858's seven worker-kit elements in the builder's preamble (phase 7 specification, 14.25), 21,020 → 22,820, measured 22,452. Planned headroom (owner, 2026-12-08; phase 7 specification, 14.12): 20,810 → 21,020, measured 20,607. After D115 (D161): phase 7 step 9's `builder` profile and its preamble, new, measured 20,450 (spec 14.9).
	builderStageMinified: 8_135, // After D115 (D161): phase 7 step 11's Offer to the team, 7,780 → 8,135, measured 8,035 (spec 14.11); #4592's Export tab and the preview's console and view, chunks the stage loads, new, measured 7,622 (spec 14.10).
	builderTeamMinified: 9_200, // After D115 (D161): phase 7 step 13's Revoke, with its reason and the confirmation naming what stops, 8,025 → 9,200, measured 9,095 (spec 14.16); phase 7 step 12's Install, 7,860 → 8,025, measured 7,924 (spec 14.14); phase 7 step 11's Team view and approval view (10.5), new, approved at 7,760, measured 7,780 after its review's fixes (spec 14.11).
	kitContentMinified: 8_540, // After D115 (D161): phase 7 step 15's `document-content-get` and `-set`, new, measured 8,370 (spec 14.15).
	kitEditorsMinified: 252_750, // After D115 (D161): FAST-AF #4815 / #4825 `violet-data-grid` 2D column virtualization, stateless cell directive, and lazy row presentation, 232,560 → 252,750, measured 250,237 (owner, D236; phase 7 specification, 14.23); phase 7 step 15's text and table editors with `violet-data-grid`, new, measured 228,383 (spec 14.15).
	connectedDocumentMinified: 10_580, // After D115 (D161): #6078 step 2's tab of a document that a connected app keeps, new, its measurement plus 5%, measured 10,078 (D270; documents specification, 12.1).
	appEventsMinified: 7_350, // After D115 (D161): #4690 cross-tab `app_event_rate` CAS and bounded `app_event_tombstone` replay keys, measured 7,188 (spec 14.21).
	automationsMinified: 32_700, // After D115 (D161): phase 7 step 16's automations' commands, wiring and executor, new, measured 32,618 (spec 14.18).
	automationsSectionMinified: 4_415, // After D115 (D161): phase 7 step 16's Automations settings entry, new, measured 4,326 (spec 14.18).
});

const HASH_LENGTH = 8;
const HASHED_FILE_PATTERN = new RegExp(`^(.+)-([A-Za-z0-9_-]{${HASH_LENGTH}})(\\.[^./]+)$`);

function compareCodeUnits(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeModuleId(id, root) {
	if (typeof id !== 'string' || id.length === 0) return '';
	const normalized = root && isAbsolute(id) ? relative(root, id) : id;
	return normalized.replaceAll('\\', '/');
}

function parseHashedFileName(fileName) {
	const normalized = fileName.replaceAll('\\', '/');
	const slash = normalized.lastIndexOf('/');
	const dir = slash >= 0 ? normalized.slice(0, slash + 1) : '';
	const baseName = slash >= 0 ? normalized.slice(slash + 1) : normalized;
	const match = HASHED_FILE_PATTERN.exec(baseName);
	if (!match) return null;
	return {
		fileName: normalized,
		dir,
		baseName,
		stem: match[1],
		hash: match[2],
		ext: match[3],
		hashlessName: `${dir}${match[1]}${match[3]}`,
	};
}

function stripFileHash(fileName) {
	const parsed = parseHashedFileName(fileName);
	return parsed ? parsed.hashlessName : fileName.replaceAll('\\', '/');
}

function chunkSortKey(item, root) {
	const facade = normalizeModuleId(item.facadeModuleId, root);
	const rawModuleIds =
		Array.isArray(item.moduleIds) && item.moduleIds.length > 0
			? item.moduleIds
			: item.modules && typeof item.modules === 'object'
				? Object.keys(item.modules)
				: [];
	const moduleIds = rawModuleIds
		.map((id) => normalizeModuleId(id, root))
		.sort(compareCodeUnits)
		.join('\0');
	const originals = Array.isArray(item.originalFileNames)
		? item.originalFileNames
				.map((id) => normalizeModuleId(id, root))
				.sort(compareCodeUnits)
				.join('\0')
		: '';
	const importsList = Array.isArray(item.imports)
		? item.imports
				.map((name) => stripFileHash(name))
				.sort(compareCodeUnits)
				.join('\0')
		: '';
	const dynamicImportsList = Array.isArray(item.dynamicImports)
		? item.dynamicImports
				.map((name) => stripFileHash(name))
				.sort(compareCodeUnits)
				.join('\0')
		: '';
	const exportsList = Array.isArray(item.exports)
		? [...item.exports].sort(compareCodeUnits).join('\0')
		: '';
	const entry = item.isEntry ? '1' : '0';
	const kind = item.type ?? 'chunk';
	return [
		kind,
		entry,
		facade,
		moduleIds,
		originals,
		importsList,
		dynamicImportsList,
		exportsList,
	].join('\x01');
}

function standInHash(seed, used) {
	for (let salt = 0; ; salt++) {
		const input = salt === 0 ? seed : `${seed}\0${salt}`;
		const candidate = createHash('sha256').update(input).digest('base64url').slice(0, HASH_LENGTH);
		if (!used.has(candidate)) {
			used.add(candidate);
			return candidate;
		}
	}
}

/**
 * Build a deterministic, single-pass normalizer that replaces each emitted file's content hash
 * with a steady stand-in of the same length and base64url alphabet (#6104).
 *
 * Each emitted chunk gets its own stand-in derived from its hashless name (and a hash-independent
 * sort position when multiple chunks share a name), so unrelated hash churn never jitters gzip
 * rows while keeping real hash compression entropy intact.
 */
export function createChunkHashNormalizer(output, options = {}) {
	const root = options.root;

	const seenFileNames = new Set();
	const seenBaseNames = new Set();
	const groups = new Map();
	for (const item of output ?? []) {
		if (!item || typeof item.fileName !== 'string') continue;
		const parsed = parseHashedFileName(item.fileName);
		if (!parsed) continue;
		if (seenFileNames.has(parsed.fileName)) {
			throw new Error(`budget: duplicate emitted fileName \`${parsed.fileName}\``);
		}
		if (seenBaseNames.has(parsed.baseName)) {
			throw new Error(`budget: duplicate emitted basename \`${parsed.baseName}\``);
		}
		seenFileNames.add(parsed.fileName);
		seenBaseNames.add(parsed.baseName);
		const entry = {
			...parsed,
			sortKey: chunkSortKey(item, root),
		};
		const list = groups.get(parsed.hashlessName) ?? [];
		list.push(entry);
		groups.set(parsed.hashlessName, list);
	}

	const standIns = new Map();
	const replacements = new Map();
	const usedHashes = new Set();

	for (const hashlessName of [...groups.keys()].sort(compareCodeUnits)) {
		const group = groups.get(hashlessName);
		group.sort((a, b) => compareCodeUnits(a.sortKey, b.sortKey));
		for (let i = 1; i < group.length; i++) {
			if (group[i].sortKey === group[i - 1].sortKey) {
				throw new Error(
					`budget: cannot assign a hash-independent order to duplicate emitted files for \`${hashlessName}\``
				);
			}
		}
		for (let i = 0; i < group.length; i++) {
			const entry = group[i];
			const seed = i === 0 ? hashlessName : `${hashlessName}#${i}`;
			const standIn = standInHash(seed, usedHashes);
			const standInBaseName = `${entry.stem}-${standIn}${entry.ext}`;
			const standInFileName = `${entry.dir}${standInBaseName}`;
			standIns.set(entry.fileName, standInFileName);
			replacements.set(entry.baseName, standInBaseName);
		}
	}

	if (replacements.size === 0) {
		return { standIns, normalize: (code) => code };
	}

	const keys = [...replacements.keys()].sort(
		(a, b) => b.length - a.length || compareCodeUnits(a, b)
	);
	const pattern = new RegExp(
		`(?<![A-Za-z0-9_.$-])(?:${keys.map(escapeRegExp).join('|')})(?![A-Za-z0-9_.$-])`,
		'g'
	);

	return {
		standIns,
		normalize: (code) => code.replace(pattern, (match) => replacements.get(match) ?? match),
	};
}

/** Measure gzip level-9 byte length after replacing emitted chunk hashes with steady stand-ins. */
export function stableGzipBytes(code, outputOrNormalizer, options = {}) {
	const normalizer =
		outputOrNormalizer && typeof outputOrNormalizer.normalize === 'function'
			? outputOrNormalizer
			: createChunkHashNormalizer(outputOrNormalizer, options);
	return gzipSync(Buffer.from(normalizer.normalize(code)), { level: 9 }).length;
}

/** Group a module id by the package it belongs to. */
function packageOf(id) {
	const path = id.replace(/\\/g, '/').replace(/\?.*$/, '');
	const store = path.match(/node_modules\/\.pnpm\/[^/]+\/node_modules\/((?:@[^/]+\/)?[^/]+)/);
	if (store) return store[1];
	const nested = path.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
	if (nested) return nested[1];
	for (const [pattern, name] of [
		[/endpoints\/loam\/packages\/([^/]+)\//, (m) => `@lushly-dev/loam-${m[1]}`],
		[/foundations\/fast-af\/packages\/violet-elements\//, () => '@lushly-dev/violet-elements'],
		[
			/foundations\/fast-af\/packages\/element\/packages\/fast-element\//,
			() => '@lushly-dev/fast-element',
		],
		[
			/\/packages\/(core|server|auth|view-state|local-db)\//,
			(m) => (m[1] === 'local-db' ? '@lushly-dev/local-db' : `@lushly-dev/afd-${m[1]}`),
		],
	]) {
		const match = path.match(pattern);
		if (match) return name(match);
	}
	return path;
}

/** Bytes per package of the chunks given, from Rolldown's rendered lengths. */
function breakdown(chunks) {
	const sizes = new Map();
	for (const chunk of chunks)
		for (const [id, info] of Object.entries(chunk.modules ?? {}))
			sizes.set(packageOf(id), (sizes.get(packageOf(id)) ?? 0) + info.renderedLength);
	return [...sizes.entries()].sort((a, b) => b[1] - a[1]);
}

async function measurePage() {
	const result = await build({ root: ROOT, logLevel: 'warn', build: { write: true } });
	const output = (Array.isArray(result) ? result : [result]).flatMap((entry) => entry.output);
	const chunks = new Map(
		output.filter((item) => item.type === 'chunk').map((c) => [c.fileName, c])
	);
	const html = readFileSync(join(ROOT, 'dist/index.html'), 'utf8');
	const initial = new Set();
	const visit = (fileName) => {
		if (initial.has(fileName)) return;
		initial.add(fileName);
		for (const imported of chunks.get(fileName)?.imports ?? []) visit(imported);
	};
	for (const match of html.matchAll(/<script[^>]+src="\.?\/?([^"]+)"/g)) visit(match[1]);
	const css = [];
	for (const match of html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\.?\/?([^"]+)"/g))
		css.push(match[1]);
	if (![...chunks.keys()].some((name) => /^assets\/surfaces-/.test(name))) {
		throw new Error('budget: the build has no `surfaces` chunk to measure');
	}
	if (![...chunks.keys()].some((name) => /^assets\/console-/.test(name))) {
		throw new Error('budget: the build has no `console` chunk to measure');
	}
	const initialChunks = [...initial].map((name) => chunks.get(name)).filter(Boolean);
	const classic = initialChunks
		.flatMap((chunk) => Object.keys(chunk.modules ?? {}))
		.filter((id) => /zod[\\/]v4[\\/](classic[\\/]|core[\\/]to-json-schema)/.test(id));
	if (classic.length > 0) {
		throw new Error(`budget: first paint holds what belongs to \`apps\`: ${classic.join(', ')}`);
	}
	// One first paint for every deployment: nothing stage B reads is in it (phase 2 specification, 2.2).
	const stageB = [...initial].filter((name) =>
		/^assets\/(apps|validate\.generated|deployment|surfaces|late|url-sync|switcher|tooltip|sections|project-summary-rows|editor|auth|sign-in|account-menu|builder)-/.test(
			name
		)
	);
	if (stageB.length > 0) {
		throw new Error(`budget: first paint holds a chunk of stage B: ${stageB.join(', ')}`);
	}
	// First paint's chunks, by name without their hash: one `index` chunk via `vite.config.ts`'s `$initial`
	// code-splitting group (#862), holding the entry, Vite's preload helper and every shared first-paint module.
	// Any chunk split off by a lazy import fails here.
	const FIRST_PAINT_CHUNKS = ['index'];
	const held = [...initial]
		.map((name) => name.replace(/^assets\//, '').replace(/-[\w-]{8}\.js$/, ''))
		.sort();
	if (held.join() !== FIRST_PAINT_CHUNKS.join()) {
		throw new Error(
			`budget: first paint's chunks changed: ${held.join(', ')}, not ${FIRST_PAINT_CHUNKS.join(', ')}`
		);
	}
	// `vite.config.ts`'s `$initial` group keeps Vite's preload helper in first paint's single `index` chunk (#862):
	// a chunk of its own would cost first paint an extra request and its gzip overhead.
	if ([...initial].some((name) => /^assets\/preload-helper-/.test(name))) {
		throw new Error(
			'budget: first paint holds a `preload-helper-` chunk: check the `$initial` group'
		);
	}
	const inInitial = Object.keys(chunks.get([...initial][0]).modules ?? {}).map((id) =>
		id.replace(/\\/g, '/')
	);
	if (!inInitial.some((id) => id.includes('vite/preload-helper'))) {
		throw new Error(
			'budget: first paint `index` chunk does not hold vite/preload-helper: check the `$initial` group'
		);
	}
	// With what it imports statically and what loaded before it has not, such as the listbox.
	const closure = (pattern, loaded) => {
		const found = new Set();
		const visitChunk = (fileName) => {
			if (loaded.has(fileName) || found.has(fileName)) return;
			found.add(fileName);
			for (const imported of chunks.get(fileName)?.imports ?? []) visitChunk(imported);
		};
		for (const name of chunks.keys()) if (pattern.test(name)) visitChunk(name);
		return found;
	};
	// In the order a page loads them, so a shared chunk, classic Zod's among them, is charged to the first.
	// `late-documents` is a chunk of its own, with a row of its own, so `late` leaves it out (2.4, step 9).
	// `late-editor` too, step 10's, with a row of its own (2.4, amended 2026-11-07), and phase 3's
	// `late-identity` (phase 3 specification, 13).
	// Phase 5's `late-copilot` too, the copilot's records and commands (phase 5 specification, 2 and 16).
	// Phase 4's `late-settings` too, its settings commands (phase 4 specification, 1 and 14).
	// Phase 6's `late-hosted` too, loaded only in a hosted `provider` shell (phase 6 specification, 14): charged below.
	const late = closure(
		/^assets\/late-(?!documents-|editor-|menus-|identity-|copilot-|settings-|hosted-)/,
		initial
	);
	if (late.size === 0) throw new Error('budget: the build has no `late` chunk to measure');
	// `loadLate` awaits it before stage B's last `setAppCommands`, so it loads after `late` and before `apps`.
	const lateDocuments = closure(/^assets\/late-documents-/, new Set([...initial, ...late]));
	if (lateDocuments.size === 0) {
		throw new Error('budget: the build has no `late-documents` chunk to measure');
	}
	// Awaited beside it in `loadLate`, so charged after `late` and `late-documents`, before `apps`.
	const lateEditor = closure(
		/^assets\/late-editor-/,
		new Set([...initial, ...late, ...lateDocuments])
	);
	if (lateEditor.size === 0) {
		throw new Error('budget: the build has no `late-editor` chunk to measure');
	}
	// Menus specification (section 13 step 4, D245–D249): awaited beside `late-editor`, before `apps`.
	const lateMenus = closure(
		/^assets\/late-menus-/,
		new Set([...initial, ...late, ...lateDocuments, ...lateEditor])
	);
	if (lateMenus.size === 0) {
		throw new Error('budget: the build has no `late-menus` chunk to measure');
	}
	// Awaited beside them, phase 3's (13): charged after `late-editor`, whose state it shares.
	const lateIdentity = closure(
		/^assets\/late-identity-/,
		new Set([...initial, ...late, ...lateDocuments, ...lateEditor, ...lateMenus])
	);
	if (lateIdentity.size === 0) {
		throw new Error('budget: the build has no `late-identity` chunk to measure');
	}
	// Phase 5's (its 2): awaited after them in `createLateParts`, so charged last of the late chunks.
	const lateCopilot = closure(
		/^assets\/late-copilot-/,
		new Set([...initial, ...late, ...lateDocuments, ...lateEditor, ...lateMenus, ...lateIdentity])
	);
	if (lateCopilot.size === 0) {
		throw new Error('budget: the build has no `late-copilot` chunk to measure');
	}
	// Phase 4's (its 1): awaited beside `late-identity` in `loadLate`, so charged after the late chunks before it.
	const lateSettings = closure(
		/^assets\/late-settings-/,
		new Set([
			...initial,
			...late,
			...lateDocuments,
			...lateEditor,
			...lateMenus,
			...lateIdentity,
			...lateCopilot,
		])
	);
	if (lateSettings.size === 0) {
		throw new Error('budget: the build has no `late-settings` chunk to measure');
	}
	const afterLate = new Set([
		...initial,
		...late,
		...lateDocuments,
		...lateEditor,
		...lateMenus,
		...lateIdentity,
		...lateCopilot,
		...lateSettings,
	]);
	// Phase 3's `auth` (13): Better Auth's client, `BetterAuthAdapter` and `SessionSync`, which stage B loads in
	// `provider` mode only, after `late-identity` and before `apps`. A `local` shell never loads it, so it is charged
	// here and left out of `afterLate`, which every deployment's later rows build on.
	const auth = closure(/^assets\/auth-/, afterLate);
	if (auth.size === 0) throw new Error('budget: the build has no `auth` chunk to measure');
	const afterAuth = new Set([...afterLate, ...auth]);
	// Phase 6's `late-hosted` (its 6.1, 6.3): the routing and the copy, loaded in stage B of a hosted `provider` shell
	// alone, so charged here, after `late`, and left out of `afterLate`, as `auth` is.
	const lateHosted = closure(/^assets\/late-hosted-/, afterLate);
	if (lateHosted.size === 0)
		throw new Error('budget: the build has no `late-hosted` chunk to measure');
	// The sign-in dialog and the account menu, each loaded on a press in a `provider` deployment, whose rail may be
	// empty, so no `surfaces` before them: charged after `auth`, with what they share with later chunks.
	const signIn = closure(/^assets\/sign-in-/, afterAuth);
	if (signIn.size === 0) throw new Error('budget: the build has no `sign-in` chunk to measure');
	const accountMenu = closure(/^assets\/account-menu-/, afterAuth);
	if (accountMenu.size === 0)
		throw new Error('budget: the build has no `account-menu` chunk to measure');
	// Phase 3's step 4: the `account` chunk, the account section, the invitations panel and the join and recovery
	// pages, loaded when one shows, after `auth` (13's estimate 46,000).
	const account = closure(/^assets\/account-(?!menu-)/, afterAuth);
	if (account.size === 0) throw new Error('budget: the build has no `account` chunk to measure');
	// The bundler parts the kernel's `src/apps/` from the validators, because the host reads with them too.
	// With `activity`, how each agent's calls go (#5635), which the first app's page to open loads.
	const apps = closure(/^assets\/(apps|validate\.generated|deployment|activity)-/, afterLate);
	if (apps.size < 4) throw new Error('budget: the build has no `apps` chunks to measure');
	const afterApps = new Set([...afterLate, ...apps]);
	// The refusal mapping (#3143): imported by `apps` or `deployment` only when a manifest or projection is refused,
	// so a healthy deployment never loads it. Charged after `apps`, which is loaded by then, and left out of `afterApps`.
	// Phase 7's app events (its 13.2 and 14.13): the publish checks and `app-event-append`, which `apps` loads on an
	// instance's first publish. Charged after `apps`, and left out of `afterApps`.
	const appEvents = closure(/^assets\/app-events-/, afterApps);
	// Phase 7's kit content (its 13.1 and 14.15): `document-content-get` and `-set`, loaded beside `late-documents` in
	// `createLateParts`, so charged after the late chunks.
	const kitContent = closure(/^assets\/kit-content-/, afterLate);
	if (kitContent.size === 0)
		throw new Error('budget: the build has no `kit-content` chunk to measure');
	// Phase 7's automations (its 13.2 and 14.18): their commands and wiring, loaded beside the builder in
	// `createLateParts`, and the executor, loaded once the person holds one; so charged after the late chunks.
	const automations = closure(/^assets\/automation-(wiring|executor)-/, afterLate);
	if (automations.size < 2)
		throw new Error(
			'budget: the build has no `automation-wiring` and `-executor` chunks to measure'
		);
	if (appEvents.size === 0)
		throw new Error('budget: the build has no `app-events` chunk to measure');
	const refusals = closure(/^assets\/refusals-/, afterApps);
	if (refusals.size === 0) throw new Error('budget: the build has no `refusals` chunk to measure');
	// The URL's chunk loads when stage B ends, after `apps` and before the surfaces start (6.3).
	const url = closure(/^assets\/url-sync-/, afterApps);
	if (url.size === 0) throw new Error('budget: the build has no `url-sync` chunk to measure');
	const afterUrl = new Set([...afterApps, ...url]);
	const surfaces = closure(/^assets\/surfaces-/, afterUrl);
	// What a view app or a console adds when it opens: the surfaces have loaded by then.
	const afterSurfaces = new Set([...afterUrl, ...surfaces]);
	const view = closure(/^assets\/view-/, afterSurfaces);
	if (view.size === 0) throw new Error('budget: the build has no `view` chunk to measure');
	// A worker app's view and handler worker (phase 7 specification, 14.5): the chrome's `worker` chunk, which `view`
	// loads only for a worker app, after it. The kernel's `worker` chunk, which `apps` imports, is loaded by then and
	// counted in `appsMinified`.
	const worker = closure(/^assets\/worker-/, new Set([...afterSurfaces, ...view]));
	if (worker.size === 0)
		throw new Error('budget: the build has no chrome `worker` chunk to measure');
	const consoleFiles = closure(/^assets\/console-/, afterSurfaces);
	const mount = closure(/^assets\/mount-/, afterSurfaces);
	if (mount.size === 0) throw new Error('budget: the build has no `mount` chunk to measure');
	// The desktop's inbound dispatcher (phase 6 specification, 10.8), loaded once stage B has, on the desktop alone:
	// charged after `apps`, with the direct registry's tool surface it adds.
	const inbound = closure(/^assets\/inbound-(?!skills-)/, afterApps);
	if (inbound.size === 0) throw new Error('budget: the build has no `inbound` chunk to measure');
	// Phase 8 step 3b (D241): the desktop's lazy skill catalog loader (`@lushly-dev/afd-server/direct-skills`
	// and `use-loam`), imported dynamically on the first `skills/*` or `resources/*` request.
	const inboundSkills = closure(/^assets\/inbound-skills-/, new Set([...afterApps, ...inbound]));
	if (inboundSkills.size === 0)
		throw new Error('budget: the build has no `inbound-skills` chunk to measure');
	// The desktop's store file (phase 6 specification, 10.5): `DesktopStoreAdapter`, `DesktopJournalSink` and the boot's
	// choice, on the desktop alone and on its first render's path: `createHostKernel` awaits it before the kernel exists,
	// so it is charged after `initial`.
	const desktopStore = closure(/^assets\/desktop-store-/, initial);
	// The move from IndexedDB (10.5, step 11e), which the store's chunk loads only when IndexedDB holds something to
	// move or check: charged after it.
	const desktopMove = closure(/^assets\/desktop-move-/, new Set([...initial, ...desktopStore]));
	if (desktopStore.size === 0)
		throw new Error('budget: the build has no `desktop-store` chunk to measure');
	if (desktopMove.size === 0)
		throw new Error('budget: the build has no `desktop-move` chunk to measure');
	// The project switcher's list, loaded on its first press (phase 2 specification, 7.2): in "the rest" of
	// 2.4's load order, so charged after the surfaces.
	const switcher = closure(/^assets\/switcher-/, afterSurfaces);
	if (switcher.size === 0) throw new Error('budget: the build has no `switcher` chunk to measure');
	// The same press on an empty shell, which loads no `apps` and never `surfaces` (7.8): what it downloads
	// after first paint, `late` and `url-sync`, the kit's listbox and option among it (2.4,
	// `switcherColdMinified`, approved by the coordinator on 2026-11-03).
	const cold = new Set([...afterLate, ...closure(/^assets\/url-sync-/, afterLate)]);
	const switcherCold = closure(/^assets\/switcher-/, cold);
	// The rail's tooltip, loaded on its first hover, focus or press, which can come before `late` (7.5).
	const tooltip = closure(/^assets\/tooltip-/, initial);
	if (tooltip.size === 0) throw new Error('budget: the build has no `tooltip` chunk to measure');
	// The projects section (phase 2 specification, 7.7), loaded when main first shows it, in "the rest" of
	// 2.4's order, so after the surfaces; with the kernel's summary rows, which `project-summary-get` loads on
	// its first call, from the section's home: what showing the section costs.
	const sections = closure(/^assets\/(sections|project-summary-rows)-/, afterSurfaces);
	if (closure(/^assets\/sections-/, afterSurfaces).size === 0) {
		throw new Error('budget: the build has no `sections` chunk to measure');
	}
	// The editor area (documents specification, 5 and 12), loaded by the URL's chunk on the first document
	// opened, restored or routed to: in "the rest" of 2.4's order, after the surfaces, which hold the app
	// surfaces' `host()` its frames mount through.
	// Less `editor-move`, a chunk of its own with a row of its own, which loads only without `moveBefore`.
	const editor = closure(/^assets\/editor-(?!move-)/, afterSurfaces);
	// A view editor's move where the browser has no `moveBefore` (documents specification, 5.6): loaded by the
	// editor area then alone, after it. Never first paint's, and charged to no other row.
	const editorMove = closure(/^assets\/editor-move-/, new Set([...afterSurfaces, ...editor]));
	if (editorMove.size === 0)
		throw new Error('budget: the build has no `editor-move` chunk to measure');
	for (const name of editorMove)
		if (initial.has(name))
			throw new Error(
				`budget: \`${name}\` is in first paint, and must load only without \`moveBefore\``
			);
	if (editor.size === 0) throw new Error('budget: the build has no `editor` chunk to measure');
	// Phase 7's kit editors (its 13.1 and 14.15): the shell's text and table editors and `violet-data-grid`, loaded by
	// the editor area when the first kit document opens, after it. Never first paint's (14.1).
	const kitEditors = closure(/^assets\/kit-editors-/, new Set([...afterSurfaces, ...editor]));
	if (kitEditors.size === 0)
		throw new Error('budget: the build has no `kit-editors` chunk to measure');
	for (const name of kitEditors)
		if (initial.has(name))
			throw new Error(
				`budget: \`${name}\` is in first paint, and must load with the first kit document`
			);
	// What the tab of a connected app's document shows (documents specification, 2.3; D270), loaded when the first one
	// opens, after the editor area. The view's frames, which a page of the app loads after it, have a row of their own.
	const connectedDocument = closure(
		/^assets\/connected-document-/,
		new Set([...afterSurfaces, ...editor])
	);
	if (connectedDocument.size === 0)
		throw new Error('budget: the build has no `connected-document` chunk to measure');
	for (const name of connectedDocument)
		if (initial.has(name))
			throw new Error(
				`budget: \`${name}\` is in first paint, and must load with the first document an app keeps`
			);
	// The documents section (documents specification, 8 and 12), loaded by the URL's chunk beside the editor
	// area's, with `loam-tree` and `violet-tree`, which an app's tree sidebar loads this chunk for: in "the
	// rest" of 2.4's order, after the surfaces.
	const documents = closure(/^assets\/documents-/, afterSurfaces);
	if (documents.size === 0)
		throw new Error('budget: the build has no `documents` chunk to measure');
	// The New menu with `violet-menu` (documents specification, 7 and 12), loaded on the New button's first
	// press or the palette's first `new` query, after the surfaces as the rest are.
	const newMenu = closure(/^assets\/new-menu-/, afterSurfaces);
	if (newMenu.size === 0) throw new Error('budget: the build has no `new` chunk to measure');
	// `loam-embed` (documents specification, 9.2), a chunk of its own the kit loads for the first editor that
	// embeds, since the `editor` chunk is at its ceiling: after the surfaces, which hold the kit's loader.
	const embed = closure(/^assets\/embed-/, afterSurfaces);
	if (embed.size === 0) throw new Error('budget: the build has no `embed` chunk to measure');
	// `loam-batch-review` (Mail step F9a, BR1), a chunk of its own the kit loads for apps that review a batch.
	const batchReview = closure(/^assets\/batch-review-/, afterSurfaces);
	if (batchReview.size === 0)
		throw new Error('budget: the build has no `batch-review` chunk to measure');
	// The settings section (phase 4 specification, 3.5 and 14), loaded by the URL's chunk when main first shows it:
	// the section, the console's schema form and the three custom editors, after the surfaces as the rest are.
	const settingsSection = closure(/^assets\/settings-/, afterSurfaces);
	// Its Automations entry (phase 7's 13.2), a chunk the section loads when that entry is first shown.
	const automationsSection = closure(
		/^assets\/automations-/,
		new Set([...afterSurfaces, ...settingsSection])
	);
	if (automationsSection.size === 0)
		throw new Error('budget: the build has no `automations` settings chunk to measure');
	if (settingsSection.size === 0)
		throw new Error('budget: the build has no `settings` chunk to measure');
	// Phase 4's overlay renderer (its 14): popovers, and a toast's link, loaded with the first, after the surfaces.
	const overlaysChunk = closure(/^assets\/overlays-/, afterSurfaces);
	if (overlaysChunk.size === 0)
		throw new Error('budget: the build has no `overlays` chunk to measure');
	// Phase 4's inbox (its 10.3 and 14), loaded by the URL's chunk when main first shows it, after the surfaces.
	const inboxChunk = closure(/^assets\/inbox-/, afterSurfaces);
	if (inboxChunk.size === 0) throw new Error('budget: the build has no `inbox` chunk to measure');
	// Phase 7's builder section (its 7 and 14.2), loaded by the URL's chunk when main first shows it, after the surfaces.
	const builderChunk = closure(/^assets\/builder-/, afterSurfaces);
	if (builderChunk.size === 0)
		throw new Error('budget: the build has no `builder` chunk to measure');
	// The chunks the builder's stage loads when it needs them (14.10): the Export tab, and a running preview's console and view.
	const builderStage = closure(
		/^assets\/(stage-export|preview-surface)-/,
		new Set([...afterSurfaces, ...builderChunk])
	);
	// Phase 7's Team view (its 10.5), loaded when the builder's path first names it.
	const builderTeam = closure(/^assets\/stage-team-/, new Set([...afterSurfaces, ...builderChunk]));
	if (builderTeam.size === 0)
		throw new Error('budget: the build has no `stage-team` chunk to measure');
	for (const name of ['stage-export', 'preview-surface'])
		if (![...builderStage].some((file) => file.startsWith(`assets/${name}-`)))
			throw new Error(`budget: the build has no \`${name}\` chunk to measure`);
	// Phase 7's `builder` profile (its section 8 and 14.9): the copilot's tool lists, binding and preamble, loaded by a
	// copilot session's first tool list or `app-*` call, after the late chunks.
	const copilotBuilder = closure(/^assets\/copilot-builder-/, afterLate);
	if (copilotBuilder.size === 0)
		throw new Error('budget: the build has no `copilot-builder` chunk to measure');
	const sizeOf = (files) =>
		[...files].reduce((sum, name) => sum + Buffer.byteLength(chunks.get(name).code), 0);
	// The copilot's panel (phase 5 specification, 16), loaded when the agents' pane first opens, after the surfaces:
	// a gzip row, as 16 sets it from the spike's measurement.
	const copilotPanel = closure(/^assets\/copilot-panel-/, afterSurfaces);
	if (copilotPanel.size === 0)
		throw new Error('budget: the build has no `copilot-panel` chunk to measure');
	const normalizer = createChunkHashNormalizer(output, { root: ROOT });
	const gzipOf = (code) => stableGzipBytes(code, normalizer);
	const gzipOfFiles = (files) =>
		[...files].reduce((sum, name) => sum + gzipOf(chunks.get(name).code), 0);
	const initialFiles = initialChunks.map((chunk) => ({
		file: chunk.fileName,
		bytes: Buffer.byteLength(chunk.code),
		gzip: gzipOf(chunk.code),
	}));
	const cssAssets = output.filter((item) => item.type === 'asset' && css.includes(item.fileName));
	// The typefaces the linked stylesheet names (D159): every font file the build emits.
	const fontAssets = output.filter(
		(item) => item.type === 'asset' && /\.(woff2?|ttf|otf)$/.test(item.fileName)
	);
	// loam-theme.css is adopted through a constructable stylesheet, so it ships inside the entry.
	let inlineCss = 0;
	for (const chunk of initialChunks)
		for (const [id, info] of Object.entries(chunk.modules ?? {}))
			if (/\.css\?inline$/.test(id)) inlineCss += info.renderedLength;
	return {
		files: initialFiles,
		lazy: [...chunks.keys()].filter((name) => !initial.has(name)),
		lateMinified: sizeOf(late),
		lateDocumentsMinified: sizeOf(lateDocuments),
		lateEditorMinified: sizeOf(lateEditor),
		lateMenusMinified: sizeOf(lateMenus),
		lateIdentityMinified: sizeOf(lateIdentity),
		lateCopilotMinified: sizeOf(lateCopilot),
		lateSettingsMinified: sizeOf(lateSettings),
		lateHostedMinified: sizeOf(lateHosted),
		copilotPanelGzip: gzipOfFiles(copilotPanel),
		authMinified: sizeOf(auth),
		signInMinified: sizeOf(signIn),
		accountMenuMinified: sizeOf(accountMenu),
		accountMinified: sizeOf(account),
		urlMinified: sizeOf(url),
		appsMinified: sizeOf(apps),
		refusalsMinified: sizeOf(refusals),
		surfacesMinified: sizeOf(surfaces),
		viewMinified: sizeOf(view),
		workerMinified: sizeOf(worker),
		consoleMinified: sizeOf(consoleFiles),
		mountMinified: sizeOf(mount),
		inboundMinified: sizeOf(inbound),
		inboundSkillsMinified: sizeOf(inboundSkills),
		desktopStoreMinified: sizeOf(desktopStore),
		desktopMoveMinified: sizeOf(desktopMove),
		switcherMinified: sizeOf(switcher),
		switcherColdMinified: sizeOf(switcherCold),
		tooltipMinified: sizeOf(tooltip),
		sectionsMinified: sizeOf(sections),
		editorMinified: sizeOf(editor),
		documentsMinified: sizeOf(documents),
		newMinified: sizeOf(newMenu),
		embedMinified: sizeOf(embed),
		batchReviewMinified: sizeOf(batchReview),
		settingsMinified: sizeOf(settingsSection),
		editorMoveMinified: sizeOf(editorMove),
		overlaysMinified: sizeOf(overlaysChunk),
		inboxMinified: sizeOf(inboxChunk),
		builderMinified: sizeOf(builderChunk),
		builderStageMinified: sizeOf(builderStage),
		builderTeamMinified: sizeOf(builderTeam),
		appEventsMinified: sizeOf(appEvents),
		kitContentMinified: sizeOf(kitContent),
		automationsMinified: sizeOf(automations),
		automationsSectionMinified: sizeOf(automationsSection),
		kitEditorsMinified: sizeOf(kitEditors),
		connectedDocumentMinified: sizeOf(connectedDocument),
		copilotBuilderMinified: sizeOf(copilotBuilder),
		jsMinified: initialFiles.reduce((sum, file) => sum + file.bytes, 0),
		jsGzip: initialFiles.reduce((sum, file) => sum + file.gzip, 0),
		cssMinified:
			cssAssets.reduce((sum, asset) => sum + Buffer.byteLength(asset.source), 0) + inlineCss,
		fontsBytes: fontAssets.reduce((sum, asset) => sum + Buffer.byteLength(asset.source), 0),
		packages: breakdown(initialChunks),
	};
}

async function measureKernel() {
	const outDir = await mkdtemp(join(tmpdir(), 'loam-kernel-budget-'));
	try {
		const entry = fileURLToPath(import.meta.resolve('@lushly-dev/loam-kernel'));
		const result = await build({
			configFile: false,
			root: ROOT,
			logLevel: 'warn',
			plugins: [zodJitlessByDefault(), narrowZodFromJsonSchema()],
			build: {
				outDir,
				emptyOutDir: true,
				write: false,
				target: 'es2022',
				minify: true,
				lib: { entry, formats: ['es'], fileName: 'kernel' },
				// Without `src/apps/` and `src/late/`, which load after first paint. What they widen in the
				// shared Zod is counted on the page's row (9.5).
				rolldownOptions: {
					external: (id) => /[\\/](apps|late)[\\/]index\.js$/.test(id),
					output: { codeSplitting: false },
				},
			},
		});
		const output = (Array.isArray(result) ? result : [result]).flatMap((entry) => entry.output);
		const chunks = output.filter((item) => item.type === 'chunk');
		return {
			kernelMinified: chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.code), 0),
			packages: breakdown(chunks),
		};
	} finally {
		await rm(outDir, { recursive: true, force: true });
	}
}

/** An app's own bundle, as its build left it: `recorded, not limited` (9.2). */
/**
 * An app's built files, recorded and never limited: a native app's `.js`, or for a view type, `checklist`
 * (step 13), its pages, each one self-contained file, the editor and the handlers' frame.
 */
function appBundle(app, kind = 'native') {
	const dist = resolve(ROOT, `../../apps/${app}/dist`);
	if (!existsSync(dist)) return null;
	const extension = kind === 'view' ? '.html' : '.js';
	const files = readdirSync(dist).filter((name) => name.endsWith(extension));
	const sources = files.map((name) => readFileSync(join(dist, name)));
	return {
		app,
		kind,
		minified: sources.reduce((sum, source) => sum + source.length, 0),
		gzip: sources.reduce((sum, source) => sum + gzipSync(source, { level: 9 }).length, 0),
	};
}

const ROWS = [
	['jsMinified', 'JavaScript, minified'],
	['jsGzip', 'JavaScript, gzip'],
	['cssMinified', 'CSS, minified, including loam-theme.css'],
	['fontsBytes', "The theme's typefaces, woff2"],
	['kernelMinified', '@lushly-dev/loam-kernel alone, minified with Zod Mini'],
	['lateMinified', "The kernel's `late` chunk and its imports, minified"],
	['lateDocumentsMinified', "The kernel's `late-documents` chunk and its imports, minified"],
	['lateEditorMinified', "The kernel's `late-editor` chunk and its imports, minified"],
	['lateMenusMinified', "The kernel's `late-menus` chunk and its imports, minified"],
	['lateIdentityMinified', "The kernel's `late-identity` chunk and its imports, minified"],
	['lateCopilotMinified', "The kernel's `late-copilot` chunk and its imports, minified"],
	['lateSettingsMinified', "The kernel's `late-settings` chunk and its imports, minified"],
	['lateHostedMinified', "The kernel's `late-hosted` chunk and its imports, minified"],
	['copilotPanelGzip', 'The `copilot-panel` chunk and its imports, gzip'],
	['copilotRuntimeAnthropicGzip', 'The copilot runtime for `anthropic` and `test`, gzip'],
	['copilotRuntimeOpenaiGzip', 'The copilot runtime for the OpenAI kinds, gzip'],
	['rendererBootstrapMinified', "The renderer frame's `bootstrap.js`, minified"],
	['rendererKitGzip', "The renderer frame's `kit.js`, the 18 Violet elements, gzip"],
	['authMinified', "The `auth` chunk, Better Auth's client and `SessionSync`, minified"],
	['signInMinified', 'The `sign-in` chunk, `loam-sign-in-dialog`, minified'],
	['accountMenuMinified', 'The `account-menu` chunk, `loam-account-menu`, minified'],
	[
		'accountMinified',
		'The `account` chunk, the account section and the join and recovery pages, minified',
	],
	['urlMinified', "The chrome's `url-sync` chunk and its imports, minified"],
	['appsMinified', "The kernel's `apps` chunks and imports, with classic Zod"],
	['refusalsMinified', "The manifest's `refusals` chunk, loaded only on a refusal, minified"],
	['surfacesMinified', "The chrome's `surfaces` chunk and its imports, minified"],
	['viewMinified', "The chrome's `view` chunk and its imports, minified"],
	['workerMinified', "The chrome's `worker` chunk, a worker app's view and handlers, minified"],
	['consoleMinified', 'The `console` chunk and its imports, minified'],
	['mountMinified', 'The `mount` chunk and its imports, minified: the MCP client'],
	['inboundMinified', "The desktop's `inbound` chunk and its imports, minified"],
	[
		'inboundSkillsMinified',
		"The desktop's lazy `inbound-skills` chunk (`direct-skills` + `use-loam`), minified",
	],
	['desktopStoreMinified', "The desktop's `desktop-store` chunk and its imports, minified"],
	['desktopMoveMinified', "The desktop's `desktop-move` chunk and its imports, minified"],
	['switcherMinified', "The chrome's `switcher` chunk and its imports, minified"],
	['switcherColdMinified', 'The `switcher` chunk on an empty shell, with the listbox, minified'],
	['tooltipMinified', "The chrome's `tooltip` chunk and its imports, minified"],
	['sectionsMinified', "The `sections` chunk, with the kernel's summary rows, minified"],
	['editorMinified', "The chrome's `editor` chunk and its imports, minified"],
	['documentsMinified', 'The `documents` chunk, with `loam-tree` and `violet-tree`, minified'],
	['newMinified', 'The `new` chunk, with `violet-menu`, minified'],
	['embedMinified', 'The `embed` chunk, `loam-embed` and its link, minified'],
	['batchReviewMinified', 'The `batch-review` chunk, `loam-batch-review`, minified'],
	[
		'settingsMinified',
		'The `settings` chunk, the settings section, its form and three editors, minified',
	],
	[
		'editorMoveMinified',
		"The `editor-move` chunk, a view editor's move with no `moveBefore`, minified",
	],
	['overlaysMinified', "The chrome's `overlays` chunk, popovers and a toast's link, minified"],
	['inboxMinified', "The chrome's `inbox` chunk, the inbox section, minified"],
	['builderMinified', "The chrome's `builder` chunk, the builder section, minified"],
	[
		'builderStageMinified',
		"The builder stage's `stage-export` and `preview-surface` chunks, minified",
	],
	['builderTeamMinified', "The builder's `stage-team` chunk, the Team view, minified"],
	[
		'appEventsMinified',
		"The kernel's `app-events` chunk, an app's publish checks and `app-event-append`, minified",
	],
	[
		'kitContentMinified',
		"The kernel's `kit-content` chunk, `document-content-get` and `-set`, minified",
	],
	[
		'automationsMinified',
		"The kernel's `automation-wiring` and `-executor` chunks, the automations' commands and executor, minified",
	],
	[
		'automationsSectionMinified',
		"The chrome's `automations` chunk, the settings' Automations entry, minified",
	],
	[
		'kitEditorsMinified',
		"The chrome's `kit-editors` chunk, the text and table editors with `violet-data-grid`, minified",
	],
	[
		'connectedDocumentMinified',
		"The chrome's `connected-document` chunk, the tab of a document that a connected app keeps, minified",
	],
	[
		'copilotBuilderMinified',
		"The kernel's `copilot-builder` chunks, the copilot's `builder` profile and its preamble, minified",
	],
];

export async function measure() {
	// Every ceiling is measured and every row has one: a row dropped from `ROWS` would leave its ceiling
	// unenforced where `ceiling-raises`, which reads `CEILINGS`, cannot see it.
	const measured = ROWS.map(([key]) => key).sort();
	const ceilings = Object.keys(CEILINGS).sort();
	if (JSON.stringify(measured) !== JSON.stringify(ceilings))
		throw new Error(
			`budget: ROWS and CEILINGS differ: ${[...new Set([...measured, ...ceilings])].filter((key) => !measured.includes(key) || !ceilings.includes(key)).join(', ')}`
		);
	const page = await measurePage();
	const kernel = await measureKernel();
	// The runtime frame's chunks, built by `@lushly-dev/loam-copilot` and copied to `sandbox/copilot/` (16).
	const frame = JSON.parse(readFileSync(resolve(ROOT, '../copilot/dist/frame/sizes.json'), 'utf8'));
	// The renderer frame's two scripts, built by `@lushly-dev/loam-renderer` and copied to `sandbox/renderer/`
	// (phase 7 specification, 14.2).
	const renderer = JSON.parse(
		readFileSync(resolve(ROOT, '../renderer/dist/sandbox/renderer/sizes.json'), 'utf8')
	);
	const values = {
		...page,
		kernelMinified: kernel.kernelMinified,
		copilotRuntimeAnthropicGzip: frame['runtime-anthropic.js'].gzipBytes,
		copilotRuntimeOpenaiGzip: frame['runtime-openai.js'].gzipBytes,
		rendererBootstrapMinified: renderer['bootstrap.js'].minBytes,
		rendererKitGzip: renderer['kit.js'].gzipBytes,
	};
	const rows = ROWS.map(([key, label]) => ({
		key,
		label,
		bytes: values[key],
		ceiling: CEILINGS[key],
		over: values[key] > CEILINGS[key],
	}));
	return {
		rows,
		page,
		kernel,
		apps: [
			...['hello', 'tally', 'tasks', 'notes'].map((app) => appBundle(app)),
			appBundle('checklist', 'view'),
		].filter(Boolean),
	};
}

async function main() {
	// After the build, whose measurements a planned headroom raise is held to (#4669), and before they are printed, so its
	// verdict is not lost in them; to stderr with `--json`.
	const json = process.argv.includes('--json');
	const { rows, page, kernel, apps } = await measure();
	const raises = runCeilingRaiseCheck({
		log: json ? console.error : console.log,
		measurements: Object.fromEntries(rows.map((row) => [row.key, row.bytes])),
	});
	if (json) {
		console.log(JSON.stringify({ rows, page, kernel, apps }, null, '\t'));
	} else {
		const pad = (text, width) => String(text).padEnd(width);
		console.log('Loaded before first paint:');
		for (const { file, bytes, gzip } of page.files)
			console.log(
				`  ${pad(file, 44)} ${pad(bytes.toLocaleString('en-US'), 8)} gzip ${gzip.toLocaleString('en-US')}`
			);
		if (page.lazy.length) console.log(`Loaded later: ${page.lazy.join(', ')}`);
		for (const row of rows)
			console.log(
				`${pad(row.label, 52)} ${pad(row.bytes.toLocaleString('en-US'), 10)} of ${pad(row.ceiling.toLocaleString('en-US'), 10)} ${row.over ? 'OVER' : `${Math.round((row.bytes / row.ceiling) * 100)}%`}`
			);
		for (const { app, kind, minified, gzip } of apps)
			console.log(
				`${pad(`${app}'s ${kind === 'view' ? 'view pages' : 'native bundle'}, recorded`, 52)} ${minified.toLocaleString('en-US')}, gzip ${gzip.toLocaleString('en-US')}`
			);
		console.log('\nThe page by package (rendered bytes, before minification of names):');
		for (const [name, bytes] of page.packages.slice(0, 15))
			console.log(`  ${pad(name, 40)} ${bytes.toLocaleString('en-US')}`);
		console.log('\nThe kernel alone by package:');
		for (const [name, bytes] of kernel.packages.slice(0, 8))
			console.log(`  ${pad(name, 40)} ${bytes.toLocaleString('en-US')}`);
	}
	const over = rows.filter((row) => row.over);
	if (over.length) {
		console.error(`\nbudget: over the ceiling: ${over.map((row) => row.label).join('; ')}`);
		process.exitCode = 1;
	}
	if (raises > 0) {
		console.error(
			`\nbudget: ${raises} ceiling change(s) without what D115's end restores (ceiling-raises above)`
		);
		process.exitCode = 1;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
