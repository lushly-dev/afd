import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RawFsBench, rawFsBench } from '../fixtures/raw-fs-drive.js';

/** #4159: Windows reads `.env.` and `.env ` as `.env`, past a deny list that matches names. */
describe('a raw /@fs/ name ending in a dot or a space', () => {
	let bench: RawFsBench;
	beforeAll(async () => {
		bench = await rawFsBench();
	});
	afterAll(async () => {
		await bench?.close();
	});

	it('is refused, never showing the file Windows would read for it', async () => {
		for (const path of ['.env.', '.env%20', '.env.%20.']) {
			const answer = await bench.request(bench.url(path));
			expect(answer.status, path).toBe(403);
			expect(answer.body, path).not.toContain('hunter2');
		}
	});
});
