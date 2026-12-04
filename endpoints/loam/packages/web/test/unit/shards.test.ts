import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WALKS, walksOf } from '../browser/documents/walks';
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
	it('walk every seed once between them', () => {
		for (const count of [1, 2, 3, 4]) {
			const walked = Array.from({ length: count }, (_, index) =>
				walksOf({ index: index + 1, count })
			);
			for (const walks of walked) expect(walks.length).toBeGreaterThan(0);
			expect(
				walked
					.flat()
					.map(([seed]) => seed)
					.sort()
			).toEqual(WALKS.map(([seed]) => seed).sort());
		}
	});

	it('read a shard, or the whole walk when none is named, and refuse anything else', () => {
		expect(readWalkShard(undefined)).toEqual({ index: 1, count: 1 });
		expect(readWalkShard('2/3')).toEqual({ index: 2, count: 3 });
		for (const value of ['', '0/3', '4/3', '2', '2/', '/3', '1/0', '1/3 ', 'a/b', '-1/3'])
			expect(() => readWalkShard(value), value).toThrow(/LOAM_WALK_SHARD/);
	});
});
