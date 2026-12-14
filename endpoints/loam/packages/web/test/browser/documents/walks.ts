/** The editor walk's seeds (`walk.test.ts`), and which of them a CI job walks (#902, #875). */
import { planShards } from '../shards';

/**
 * A seed, its steps, the share of them that are view steps, and whether it moves view editors, opens checklists,
 * or strips `Element.prototype.moveBefore`.
 * Not `readonly`: `it.each` gives a test the members of a readonly tuple as one union type.
 */
export type WalkCase = [
	seed: number,
	length: number,
	views: number,
	moves?: boolean,
	checklists?: boolean,
	noMoveBefore?: boolean,
];

/** Which walk suite runs: the 15-seed pull-request set (`pr`), or the longer daily/manual set (`long`, #875). */
export type WalkSuite = 'pr' | 'long';

/** Per-seed Vitest timeout for each walk suite: 10 minutes on PRs, 20 minutes on the longer walks (#875). */
export const WALK_TIMEOUT_MS: Readonly<Record<WalkSuite, number>> = {
	pr: 600_000,
	long: 1_200_000,
};

// The eleven seeds walk as they always have; the last two also take step 12's view steps, from a stream of
// their own, since any added step moves a seed's path and the eleven's paths are what found their bugs. Kept
// to these two dedicated seeds, so the eleven keep their paths and their reopens, as the coordinator accepted
// on 2026-11-09.
export const WALKS: readonly WalkCase[] = [
	[0x5eed10, 200, 0],
	[9, 200, 0],
	[12, 200, 0],
	[20, 200, 0],
	[32, 300, 0],
	[43, 300, 0],
	[100, 200, 0],
	[1, 200, 0],
	[2, 200, 0],
	[0xdeadbeef, 200, 0],
	[42, 200, 0],
	[5, 200, 0.17],
	// Seed 77 walks a browser with no `moveBefore` (5.6, step 12).
	[77, 200, 0.17, false, false, true],
	// And one that also has an agent move view editors' tabs, with `moveBefore` (the re-check's N-B1).
	[7, 200, 0.17, true],
	// And one, step 13's, whose view steps also open, add to and tick checklists, the second type.
	[13, 200, 0.17, false, true],
];

/**
 * Additional longer seeds walked daily and on manual runs (`test:walk:long`, #875): ten seeds of 400 to 500
 * steps disjoint from {@link WALKS}, covering core editors, view editors, view moves, browsers without
 * `moveBefore` (with and without explicit view moves), and checklists across three shards (~25–35 runner-minutes).
 */
export const LONG_WALKS: readonly WalkCase[] = [
	[505, 500, 0],
	[606, 500, 0],
	[111, 400, 0.17],
	[222, 400, 0.17],
	[701, 400, 0.17, true],
	[702, 400, 0.17, true],
	[771, 400, 0.17, false, false, true],
	[772, 400, 0.17, true, false, true],
	[802, 400, 0.17, false, true],
	[803, 400, 0.17, false, true],
];

/** The suite `LOAM_WALK_SUITE` names (`pr` or `long`), defaulting to `pr` when unset. Anything else is refused. */
export function readWalkSuite(value: string | undefined): WalkSuite {
	if (value === undefined) return 'pr';
	if (value === 'pr' || value === 'long') return value;
	throw new Error(`LOAM_WALK_SUITE is "${value}", not pr or long`);
}

/** Per-seed Vitest timeout for `suite`. */
export const walkTimeoutOf = (suite: WalkSuite): number => WALK_TIMEOUT_MS[suite];

/** A walk's time in CI: about a third of a second a step, and half as much again with view steps (2026-12-03). */
const secondsOf = ([, length, views]: WalkCase) => length * 0.32 * (views > 0 ? 1.4 : 1);

/** The walks of one shard, in their order. */
export function walksOf(
	{ index, count }: { index: number; count: number },
	suite: WalkSuite = 'pr'
): WalkCase[] {
	const cases = suite === 'long' ? LONG_WALKS : WALKS;
	const plan = planShards(
		cases.map((walk) => ({ id: String(walk[0]), seconds: secondsOf(walk) })),
		count
	);
	return cases.filter((walk) => plan.get(String(walk[0])) === index);
}
