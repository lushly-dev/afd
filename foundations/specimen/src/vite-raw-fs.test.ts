import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	OTHER_DRIVE,
	type RawFsBench,
	rawFsBench,
	WORK,
	WORK_DRIVE,
} from '../fixtures/raw-fs-drive.js';
import { crossDriveRawFile, keepRawFsDrive } from './vite.js';

/** #4159: Vite's raw `/@fs/` handler drops the drive on Windows and looks on the working one. */
describe('a raw /@fs/ file on another drive', () => {
	it('is named when its drive is not the working directory’s, on Windows only', () => {
		const d = OTHER_DRIVE;
		const named = (url: string, cwd = WORK, windows = true) => crossDriveRawFile(url, cwd, windows);
		expect(named(`/@fs/${d}:/project/a.json`)).toBe(`${d}:/project/a.json`);
		expect(named(`/@fs/${d.toLowerCase()}:/project/a%20b.json?raw`)).toBe(
			`${d.toLowerCase()}:/project/a b.json`
		);
		// Resolved as Windows reads it: an encoded backslash cannot climb out of an allowed folder.
		expect(named(`/@fs/${d}:/project/..%5Csecret.json`)).toBe(`${d}:/secret.json`);
		expect(named(`/@fs/${d}:/project/%2e%2e/secret.json`)).toBe(`${d}:/secret.json`);
		// A URL whose own `..` climbs out of the prefix is not a /@fs/ file at all.
		expect(named(`/@fs/../xxxx${d}:/project/a.json`)).toBeUndefined();
		// The working drive, in either case, is the one Vite already resolves on.
		const c = WORK_DRIVE;
		expect(named(`/@fs/${c}:/project/a.json`, `${c.toLowerCase()}:\\work`)).toBeUndefined();
		// A share, a path with no drive, another prefix and an undecodable path stay Vite's.
		expect(named('/@fs//server/share/a.json')).toBeUndefined();
		expect(named('/@fs/project/a.json')).toBeUndefined();
		expect(named(`/@id/${d}:/project/a.json`)).toBeUndefined();
		expect(named(`/@fs/${d}:/%E0%A4%A`)).toBeUndefined();
		expect(named(`/@fs/${d}:/project/a.json`, WORK, false)).toBeUndefined();
	});

	it('stands ahead of the handler of the Vite release in use', async () => {
		const root = await mkdtemp(join(tmpdir(), 'specimen-raw-fs-'));
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, ws: false },
		});
		const names = () =>
			server.middlewares.stack.map((entry) => (entry.handle as { name?: string }).name);
		try {
			expect(names()).toContain('viteServeRawFsMiddleware');
			expect(keepRawFsDrive(server)).toBe(true);
			expect(names()).not.toContain('viteServeRawFsMiddleware');
			expect(names()).toContain('specimenServeRawFsMiddleware');
		} finally {
			await server.close();
			await rm(root, { recursive: true, force: true, maxRetries: 10 });
		}
	});
});

describe('Specimen’s raw /@fs/ handler', () => {
	let bench: RawFsBench;
	beforeAll(async () => {
		bench = await rawFsBench();
	});
	afterAll(async () => {
		await bench?.close();
	});

	it('serves an allowed file with its type and the server’s headers, and HEAD without a body', async () => {
		expect(await bench.request(bench.url('a.json'))).toEqual({
			reached: [],
			status: 200,
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'cache-control': 'no-cache',
				'x-bench': 'specimen',
			},
			body: '{"a":1}',
		});
		const head = await bench.request(bench.url('a.json'), 'HEAD');
		expect(head).toMatchObject({ status: 200 });
		expect(head.body).toBeUndefined();
	});

	it('refuses a denied file, and passes on a missing one', async () => {
		const denied = await bench.request(bench.url('.env'));
		expect(denied.status).toBe(403);
		expect(denied.body).not.toContain('hunter2');
		expect((await bench.request(bench.url('missing.json'))).reached).toEqual(['next']);
	});

	it('leaves another method, another platform and the working drive to Vite', async () => {
		expect((await bench.request(bench.url('a.json'), 'POST')).reached).toEqual(['vite', 'next']);
		expect((await bench.request(bench.url('a.json'), 'GET', false)).reached).toEqual([
			'vite',
			'next',
		]);
		expect((await bench.request(`/@fs/${WORK_DRIVE}:/project/a.json`)).reached).toEqual([
			'vite',
			'next',
		]);
	});
});
