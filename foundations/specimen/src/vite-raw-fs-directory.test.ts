import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RawFsBench, rawFsBench } from '../fixtures/raw-fs-drive.js';

/** #4159: Vite's raw handler passes a directory on unread, whether or not it is allowed. */
describe('a raw /@fs/ directory', () => {
	let bench: RawFsBench;
	beforeAll(async () => {
		bench = await rawFsBench();
	});
	afterAll(async () => {
		await bench?.close();
	});

	it('passes on, saying nothing of whether it exists', async () => {
		for (const path of ['assets', '.env.d'])
			expect(await bench.request(bench.url(path)), path).toEqual({
				reached: ['next'],
				headers: {},
			});
	});
});
