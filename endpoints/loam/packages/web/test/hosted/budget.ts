/**
 * Section 14's ceilings for P6-H1 (phase 6 specification, section 14; #1062, #1125) and P6-H4's `tools/list` (#3830), enforced only in
 * `loam.yml`'s `Hosted development profile` job (`CI=true`), the place section 14 measures.
 *
 * - Cold start: the median of `COLD_STARTS` (5) `loam-host dev` cold starts, each from its own empty
 *   directory. Set again on 2026-12-09 (#4783, the owner's decision; section 14.8) by the rule #1125 set it by, now
 *   over every event the job gates: the 110 runs `P6_H1_MEDIANS_MS` holds, 95th percentile 381 ms (105th of 110),
 *   plus 25%, rounded up = 477 ms (replacing 405 ms, set on 2026-11-22 from 20 `main` runs alone, whose p95 was 324 ms).
 * - Resident memory: three `ubuntu-latest` samples of 93 MB, plus 25%, approved by the coordinator
 *   2026-11-10 (recent 20 `main` runs measure 95 to 97 MB).
 */

/**
 * The cold-start medians (ms) of every `Hosted development profile` run that finished between 2026-12-09 00:15Z and 18:03Z
 * (runs `48193006689` to `48367318594`), by the event that ran it, newest first: the job's `P6-H1 measurement` lines (#4783).
 */
export const P6_H1_MEDIANS_MS = {
	pullRequest: [
		344, 358, 323, 369, 369, 361, 221, 367, 279, 274, 360, 361, 293, 296, 294, 358, 232, 238, 367,
		301, 381, 284, 240, 357, 316, 362, 234, 338, 292, 257, 353, 355, 282, 360, 295, 214, 353, 364,
		309, 223, 323, 372, 303, 288, 356, 307, 354, 224, 401, 247, 280, 318, 234, 222, 282, 385, 267,
		359, 208, 275, 353, 338, 375, 244, 328, 316, 307, 357, 285, 292, 320, 242, 363, 355, 298, 356,
		342,
	],
	mergeGroup: [
		280, 365, 369, 348, 303, 358, 276, 381, 312, 363, 217, 232, 390, 428, 289, 354, 280, 276, 274,
		211, 283, 312, 232,
	],
	main: [234, 231, 275, 348, 230, 286, 325],
	workflowDispatch: [373, 280, 243],
} as const;

/** Nearest-rank 95th percentile plus 25%, rounded up (section 14); shared with first paint's ceiling, outside the lane. */
export { p95CeilingMs } from '../p95-ceiling';

/**
 * `tools/list`'s p95 over `TOOLS_LIST_REQUESTS` requests, as `Hosted development profile` logged it in 404 runs between
 * 2026-11-29 and 2026-12-04 (`46314669728` to `47301810861`; #3830): the runs read of each event the job gates, not every one
 * (14.4), and their high end in ms with the run that measured it.
 */
export const TOOLS_LIST_SAMPLES = {
	main: { runs: 146, highMs: 4, run: '46870304631' },
	mergeGroup: { runs: 203, highMs: 5.3, run: '46896214556' },
	pullRequest: { runs: 55, highMs: 3.9, run: '47192157441' },
} as const;

/** Requests per run whose p95 is section 14's `tools/list` sample. */
export const TOOLS_LIST_REQUESTS = 200;

/**
 * Section 14's `tools/list` ceiling (14.4): the samples' high end plus 25%, rounded up, where the job measures it. Elsewhere,
 * on a developer's machine under any load, a bound that only a broken route reaches.
 */
export const TOOLS_LIST_P95_MS = { ci: 7, local: 500 } as const;

/** Section 14's CI ceilings for P6-H1 (`CI=true`). */
export const SECTION_14_CEILINGS = { coldStartMs: 477, residentMb: 117 } as const;

/** Cold starts per run, each from its own empty directory; their median is section 14's sample (#1062). */
export const COLD_STARTS = 5;

/** Elsewhere, a developer's machine under any load: resident memory stays asserted; cold start warns above this bound (#2760). */
export const LOCAL_BOUNDS = { coldStartMs: 3_000, residentMb: 300 } as const;

/** Why a cold-start run off CI warns past `LOCAL_BOUNDS.coldStartMs` rather than failing (mirrors `first-paint-budget.ts`, #2760). */
export const COLD_START_LOCAL_NOTE =
	"warned, not failed: off CI a developer's machine under concurrent build load is not the CI runner section 14's ceiling was set on";

/** Whether this run asserts section 14's strict ceilings: the CI runner the samples came from. */
export const assertsSection14Ceilings = (
	env: Record<string, string | undefined> = process.env
): boolean => env.CI === 'true';
