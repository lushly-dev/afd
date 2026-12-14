import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	LONG_WALKS,
	readWalkSuite,
	WALK_TIMEOUT_MS,
	WALKS,
	walksOf,
	walkTimeoutOf,
} from '../browser/documents/walks';
import {
	FILE_SECONDS,
	planShards,
	readWalkShard,
	SHARD_HEAD_START,
	SPECIMEN_SHARD,
	weighFile,
} from '../browser/shards';

const BROWSER = fileURLToPath(new URL('../browser/', import.meta.url));
const FILES = readdirSync(BROWSER, { recursive: true, encoding: 'utf8' })
	.map((path) => path.replaceAll('\\', '/'))
	.filter((path) => path.endsWith('.test.ts'))
	.filter((path) => path !== 'documents/walk.test.ts' && !path.startsWith('engines/'));
const ITEMS = FILES.map((path) => weighFile(path, readFileSync(join(BROWSER, path), 'utf8')));

/** Each shard's seconds under a plan. */
const loadsOf = (plan: ReadonlyMap<string, number>, count: number) =>
	Array.from({ length: count }, (_, index) =>
		ITEMS.filter((item) => plan.get(item.id) === index + 1).reduce(
			(sum, item) => sum + item.seconds,
			SHARD_HEAD_START[index + 1] ?? 0
		)
	);

describe("the Chromium suite's shards", () => {
	it('gives every file one shard that exists, whatever the count and the order it is given', () => {
		for (const count of [1, 2, 3, 4, 7]) {
			const plan = planShards(ITEMS, count, SHARD_HEAD_START);
			expect([...plan.keys()].sort()).toEqual([...FILES].sort());
			for (const shard of plan.values()) {
				expect(shard).toBeGreaterThanOrEqual(1);
				expect(shard).toBeLessThanOrEqual(count);
			}
			const reversed = planShards([...ITEMS].reverse(), count, SHARD_HEAD_START);
			expect([...reversed].sort()).toEqual([...plan].sort());
		}
	});

	it("keeps the files that need Specimen's host in the one shard that builds it", () => {
		const plan = planShards(ITEMS, 4, SHARD_HEAD_START);
		const host = ITEMS.filter((item) => item.shard !== undefined).map((item) => item.id);
		expect(host).toContain('specimen.test.ts');
		expect(host).toContain('patterns.test.ts');
		for (const id of host) expect(plan.get(id), id).toBe(SPECIMEN_SHARD);
	});

	it('balances the four jobs of loam.yml to within a minute', () => {
		const loads = loadsOf(planShards(ITEMS, 4, SHARD_HEAD_START), 4);
		expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(60);
	});

	it('weighs only files that exist', () => {
		expect(Object.keys(FILE_SECONDS).filter((path) => !FILES.includes(path))).toEqual([]);
	});

	it('refuses two items of one name, since one would hide the other', () => {
		const item = { id: 'a', seconds: 1 };
		expect(() => planShards([item, item], 2)).toThrow(/named a/);
	});
});

describe("the editor walk's shards", () => {
	it('walk every seed once between them, for both the pull-request and long suites', () => {
		for (const [suite, expected] of [
			['pr', WALKS],
			['long', LONG_WALKS],
		] as const) {
			for (const count of [1, 2, 3, 4]) {
				const walked = Array.from({ length: count }, (_, index) =>
					walksOf({ index: index + 1, count }, suite)
				);
				for (const walks of walked) expect(walks.length).toBeGreaterThan(0);
				expect(
					walked
						.flat()
						.map(([seed]) => seed)
						.sort(),
					`${suite} count=${count}`
				).toEqual(expected.map(([seed]) => seed).sort());
			}
		}
	});

	it('keeps the long walk disjoint from the pull-request seeds, longer per seed, and covering every mode', () => {
		const prSeeds = new Set(WALKS.map(([seed]) => seed));
		expect(LONG_WALKS.length).toBeGreaterThanOrEqual(10);
		for (const [seed, length] of LONG_WALKS) {
			expect(prSeeds.has(seed), `long seed ${seed} overlaps WALKS`).toBe(false);
			expect(length, `long seed ${seed} length`).toBeGreaterThanOrEqual(400);
		}
		expect(LONG_WALKS.some(([, , views]) => views === 0)).toBe(true);
		expect(
			LONG_WALKS.some(
				([, , views, moves, checklists, noMoveBefore]) =>
					views > 0 && !moves && !checklists && !noMoveBefore
			)
		).toBe(true);
		expect(
			LONG_WALKS.some(([, , , moves, , noMoveBefore]) => moves === true && !noMoveBefore)
		).toBe(true);
		expect(
			LONG_WALKS.some(([, , , moves, , noMoveBefore]) => !moves && noMoveBefore === true)
		).toBe(true);
		expect(
			LONG_WALKS.some(([, , , moves, , noMoveBefore]) => moves === true && noMoveBefore === true)
		).toBe(true);
		expect(LONG_WALKS.some(([, , , , checklists]) => checklists === true)).toBe(true);
		// Seed 77 keeps its browser-without-moveBefore behaviour through the explicit flag, not a special case.
		expect(WALKS.find(([seed]) => seed === 77)?.[5]).toBe(true);
	});

	it('read a shard, or the whole walk when none is named, and refuse anything else', () => {
		expect(readWalkShard(undefined)).toEqual({ index: 1, count: 1 });
		expect(readWalkShard('2/3')).toEqual({ index: 2, count: 3 });
		for (const value of ['', '0/3', '4/3', '2', '2/', '/3', '1/0', '1/3 ', 'a/b', '-1/3'])
			expect(() => readWalkShard(value), value).toThrow(/LOAM_WALK_SHARD/);
	});

	it('read a walk suite, defaulting to pr, and refuse anything else', () => {
		expect(readWalkSuite(undefined)).toBe('pr');
		expect(readWalkSuite('pr')).toBe('pr');
		expect(readWalkSuite('long')).toBe('long');
		for (const value of ['', 'PR', 'Long', 'daily', 'pr '])
			expect(() => readWalkSuite(value), value).toThrow(/LOAM_WALK_SUITE/);
	});

	it('gives the long walk a wider per-seed timeout that neither walk.test.ts nor vitest.walk-long.config.ts shadows', () => {
		expect(walkTimeoutOf('pr')).toBe(WALK_TIMEOUT_MS.pr);
		expect(walkTimeoutOf('long')).toBeGreaterThan(walkTimeoutOf('pr'));
		const testSource = readFileSync(join(BROWSER, 'documents/walk.test.ts'), 'utf8');
		expect(testSource).toMatch(/walkTimeoutOf\(suite\)/);
		expect(testSource).not.toMatch(/start === 77/);
		const longConfig = readFileSync(
			fileURLToPath(new URL('../../vitest.walk-long.config.ts', import.meta.url)),
			'utf8'
		);
		const configuredTimeout = Number(
			/testTimeout:\s*([\d_]+)/.exec(longConfig)?.[1]?.replaceAll('_', '')
		);
		expect(configuredTimeout).toBeGreaterThanOrEqual(walkTimeoutOf('long'));
	});
});
