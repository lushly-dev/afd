import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RawFsBench, rawFsBench } from '../fixtures/raw-fs-drive.js';

/** #4159: a link is refused by what it reaches, as Specimen's static directories refuse it. */
describe('a raw /@fs/ link', () => {
	let bench: RawFsBench;
	beforeAll(async () => {
		bench = await rawFsBench();
	});
	afterAll(async () => {
		await bench?.close();
	});

	it('to a denied file, or out of the allowed folder, is refused', async () => {
		for (const path of ['linked.txt', 'away.txt']) {
			const answer = await bench.request(bench.url(path));
			expect(answer.status, path).toBe(403);
			expect(answer.body, path).not.toContain('hunter2');
		}
	});
});
