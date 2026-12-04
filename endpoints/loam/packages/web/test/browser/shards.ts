/**
 * How CI splits the Chromium suite and the editor walk between jobs (`loam.yml`, #902): by measured time, so the jobs
 * finish together. Vitest's own `--shard` splits by a hash of each file's path, which gave one half twice the other's
 * time. A run with no shard takes everything, as `pnpm verify` does. `vitest.browser.config.ts` reads it for `--shard`.
 *
 * The weights are only a balance, never a list of what runs: a file with none takes {@link DEFAULT_SECONDS}, and every
 * file is in exactly one shard whatever they say. Measure them again when one shard outlasts the rest by minutes.
 */
/**
 * Seconds a file took on `ubuntu-latest`, the median of five runs of 2026-12-03 (47199668658, 47208914441, 47226087489,
 * 47230221730, 47256823255), for the files over {@link DEFAULT_SECONDS} by half or more.
 */
export const FILE_SECONDS: Readonly<Record<string, number>> = {
	'specimen.test.ts': 145,
	'documents/editor.test.ts': 137,
	'apps/view.test.ts': 71,
	'scope/rail.test.ts': 52,
	'documents/references.test.ts': 50,
	'apps/console.test.ts': 46,
	'inbox.test.ts': 43,
	'identity/accessibility.test.ts': 41,
	'documents/provider-marks.test.ts': 36,
	'documents/new.test.ts': 36,
	'scope/projects.test.ts': 35,
	'patterns.test.ts': 35,
	'scope/url.test.ts': 28,
	'documents/accessibility.test.ts': 27,
	'identity/account.test.ts': 23,
	'keybindings.test.ts': 22,
	'apps/accessibility.test.ts': 20,
	'settings.test.ts': 18,
	'scenarios.test.ts': 16,
	'apps/dialogs.test.ts': 16,
	'identity/sign-in.test.ts': 16,
	'budget.test.ts': 15,
};

/** A file the table leaves out: the rest were 3 to 14 s. */
export const DEFAULT_SECONDS = 9;

/**
 * The shard that takes every file that needs Specimen's native host, so one job builds it: `loam.yml` gives only this
 * shard the Rust toolchain, and `scripts/repository-contract.test.mjs` holds the two together.
 */
export const SPECIMEN_SHARD = 2;

/**
 * What a shard's job does besides these files, in seconds over the others: the first is in "Build, unit and Chromium",
 * after the typecheck and the unit suites; {@link SPECIMEN_SHARD} builds the host.
 */
export const SHARD_HEAD_START: Readonly<Record<number, number>> = { 1: 150, [SPECIMEN_SHARD]: 75 };

export interface Weighed {
	/** Unique among the items: the order between equal weights, so every job of a run plans the same. */
	readonly id: string;
	readonly seconds: number;
	/** The shard that must take it. */
	readonly shard?: number;
}

/** Each item's shard, from 1 to `count`: the longest first, each to the shard with the least so far. */
export function planShards(
	items: readonly Weighed[],
	count: number,
	headStart: Readonly<Record<number, number>> = {}
): ReadonlyMap<string, number> {
	const loads = Array.from({ length: count }, (_, index) => headStart[index + 1] ?? 0);
	const plan = new Map<string, number>();
	const take = (item: Weighed, shard: number) => {
		if (plan.has(item.id)) throw new Error(`Two items to shard are named ${item.id}`);
		plan.set(item.id, shard);
		loads[shard - 1] = (loads[shard - 1] ?? 0) + item.seconds;
	};
	const byTime = [...items].sort((a, b) => b.seconds - a.seconds || (a.id < b.id ? -1 : 1));
	// A run of fewer shards than the one named gives its items to the last.
	for (const item of byTime) if (item.shard) take(item, Math.min(item.shard, count));
	for (const item of byTime) if (!item.shard) take(item, loads.indexOf(Math.min(...loads)) + 1);
	return plan;
}

/** A browser test file as {@link planShards} reads it, by its path from `test/browser`. */
export function weighFile(path: string, source: string): Weighed {
	return {
		id: path,
		seconds: FILE_SECONDS[path] ?? DEFAULT_SECONDS,
		...(/from '@lushly-dev\/specimen'/.test(source) ? { shard: SPECIMEN_SHARD } : {}),
	};
}

/**
 * The shard `LOAM_WALK_SHARD` names, as `<index>/<count>`, or the one shard of a run that names none. Anything else is
 * refused: a value read as no shard, or as one past the last, would walk the wrong seeds and pass.
 */
export function readWalkShard(value: string | undefined): { index: number; count: number } {
	if (value === undefined) return { index: 1, count: 1 };
	const [, index, count] = /^([1-9]\d?)\/([1-9]\d?)$/.exec(value)?.map(Number) ?? [];
	if (!index || !count || index > count)
		throw new Error(
			`LOAM_WALK_SHARD is "${value}", not <index>/<count> with index from 1 to count`
		);
	return { index, count };
}
