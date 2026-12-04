/** The editor walk's seeds (`walk.test.ts`), and which of them a CI job walks (#902). */
import { planShards } from '../shards';

/**
 * A seed, its steps, the share of them that are view steps, and whether it moves view editors and opens checklists.
 * Not `readonly`: `it.each` gives a test the members of a readonly tuple as one union type.
 */
export type WalkCase = [
	seed: number,
	length: number,
	views: number,
	moves?: boolean,
	checklists?: boolean,
];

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
	[77, 200, 0.17],
	// And one that also has an agent move view editors' tabs, with `moveBefore` (the re-check's N-B1).
	[7, 200, 0.17, true],
	// And one, step 13's, whose view steps also open, add to and tick checklists, the second type.
	[13, 200, 0.17, false, true],
];

/** A walk's time in CI: about a third of a second a step, and half as much again with view steps (2026-12-03). */
const secondsOf = ([, length, views]: WalkCase) => length * 0.32 * (views > 0 ? 1.4 : 1);

/** The walks of one shard, in their order. */
export function walksOf({ index, count }: { index: number; count: number }): WalkCase[] {
	const plan = planShards(
		WALKS.map((walk) => ({ id: String(walk[0]), seconds: secondsOf(walk) })),
		count
	);
	return WALKS.filter((walk) => plan.get(String(walk[0])) === index);
}
