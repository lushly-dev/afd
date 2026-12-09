/**
 * #4766: a frame build's output folder (`scripts/frame-out.mjs`), which the renderer's and the copilot's
 * `build-frame.mjs` write through. A second build that starts while the first is writing must not remove the first's
 * files, and a failed build must leave the last good output in place.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildInto } from '../scripts/frame-out.mjs';

const root = mkdtempSync(join(tmpdir(), 'loam-frame-out-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * The shape of `build-frame.mjs`: write `bootstrap.js`, wait on `beforeRead` (the bundles), then read it back for the
 * record. `beforeWrite` holds a build between preparing its folder and writing, where a second build used to sit.
 */
function frameBuild(
	out: string,
	label: string,
	gates: {
		started?: () => void;
		beforeWrite?: Promise<void>;
		wrote?: () => void;
		beforeRead?: Promise<void>;
	}
) {
	return buildInto(out, async (dir: string) => {
		gates.started?.();
		await gates.beforeWrite;
		await writeFile(join(dir, 'bootstrap.js'), label);
		gates.wrote?.();
		await gates.beforeRead;
		const back = await readFile(join(dir, 'bootstrap.js'), 'utf8');
		await writeFile(join(dir, 'modules.json'), JSON.stringify({ bootstrap: back }));
	});
}

function latch() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

describe('#4766: a frame build writes its output whole', () => {
	it('#4766: two overlapping builds both finish, and the output is one build complete', async () => {
		const out = join(root, 'overlap', 'renderer');
		const firstRead = latch();
		const firstWrote = latch();
		const secondWrite = latch();
		const secondStarted = latch();
		// The first build has written `bootstrap.js` and is bundling; the second has prepared its folder, not written.
		const first = frameBuild(out, 'first', {
			wrote: firstWrote.open,
			beforeRead: firstRead.opened,
		});
		await firstWrote.opened;
		const second = frameBuild(out, 'second', {
			started: secondStarted.open,
			beforeWrite: secondWrite.opened,
		});
		await secondStarted.opened;
		firstRead.open();
		await first;
		secondWrite.open();
		await second;
		const shipped = readFileSync(join(out, 'bootstrap.js'), 'utf8');
		expect(['first', 'second']).toContain(shipped);
		expect(JSON.parse(readFileSync(join(out, 'modules.json'), 'utf8'))).toEqual({
			bootstrap: shipped,
		});
		expect(readdirSync(join(root, 'overlap'))).toEqual(['renderer']);
	});

	it('#4766: builds that swap in at the same moment all finish, and the output is one build whole', async () => {
		const files = [
			'bootstrap.js',
			'kit.js',
			'handlers.js',
			'index.html',
			'handlers.html',
			'sizes.json',
		];
		const parent = join(root, 'swaps');
		const out = join(parent, 'renderer');
		for (let round = 0; round < 50; round++) {
			const swap = latch();
			const builds = [0, 1, 2, 3].map((build) =>
				buildInto(out, async (dir: string) => {
					for (const name of files) await writeFile(join(dir, name), `${round}:${build}`);
					await swap.opened;
				})
			);
			swap.open();
			const settled = await Promise.allSettled(builds);
			expect(settled.filter((result) => result.status === 'rejected')).toEqual([]);
			expect(readdirSync(out).sort()).toEqual([...files].sort());
			const labels = new Set(files.map((name) => readFileSync(join(out, name), 'utf8')));
			expect(labels.size).toBe(1);
			expect(readdirSync(parent)).toEqual(['renderer']);
		}
	});

	it('#4766: a failed build leaves the last output in place and no staging folder behind', async () => {
		const out = join(root, 'failed', 'frame');
		await frameBuild(out, 'good', {});
		await expect(
			buildInto(out, async (dir: string) => {
				await writeFile(join(dir, 'bootstrap.js'), 'half');
				throw new Error('bundle failed');
			})
		).rejects.toThrow('bundle failed');
		expect(readFileSync(join(out, 'bootstrap.js'), 'utf8')).toBe('good');
		expect(readdirSync(join(root, 'failed'))).toEqual(['frame']);
	});
});
