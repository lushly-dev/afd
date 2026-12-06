/**
 * P7-A3's handler frame (phase 7 specification, 3.4; step 3), on the built `handlers.js` (`pnpm -F
 * @lushly-dev/loam-renderer build` first), run in a context whose window, worker and blob are the test's: it starts a
 * worker only for its parent's `loam.worker-handlers` with string code and exactly one port, once, and hands that
 * worker the app port alone.
 */

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const CODE = readFileSync(new URL('../dist/sandbox/renderer/handlers.js', import.meta.url), 'utf8');

interface Started {
	url: string;
	posted: Array<{ message: unknown; transfer: unknown[] }>;
}

/** Runs the frame's script; `post` delivers a message to its window as a parent or another sender would. */
function frame() {
	const parent = { name: 'parent' };
	let listener: ((event: unknown) => void) | undefined;
	const workers: Started[] = [];
	const blobs: unknown[][] = [];
	const context = {
		window: {
			parent,
			addEventListener: (type: string, handler: (event: unknown) => void) => {
				if (type === 'message') listener = handler;
			},
		},
		URL: { createObjectURL: (blob: { parts: unknown[] }) => `blob:${blobs.push(blob.parts)}` },
		Blob: class {
			constructor(readonly parts: unknown[]) {}
		},
		Worker: class {
			readonly started: Started;
			constructor(url: string) {
				this.started = { url, posted: [] };
				workers.push(this.started);
			}
			postMessage(message: unknown, transfer: unknown[]) {
				this.started.posted.push({ message, transfer });
			}
		},
		Object,
	};
	runInNewContext(CODE, context);
	return {
		parent,
		workers,
		blobs,
		post(data: unknown, ports: unknown[], source: unknown = parent) {
			listener?.({ data, ports, source });
		},
	};
}

describe('P7-A3: the handler frame starts one handler worker, for its parent, with the app port alone (3.4)', () => {
	it('P7-A3: a start from anything but the parent, without string code, or with other than one port starts nothing', () => {
		const f = frame();
		const port = { name: 'app' };
		f.post({ kind: 'loam.worker-handlers', code: 'self.x = 1;' }, [port], { name: 'a view' });
		f.post({ kind: 'loam.worker-handlers', code: 'self.x = 1;' }, [port], null);
		f.post({ kind: 'loam.worker-handlers', code: 42 }, [port]);
		f.post({ kind: 'loam.worker-handlers', code: 'self.x = 1;' }, []);
		f.post({ kind: 'loam.worker-handlers', code: 'self.x = 1;' }, [port, { name: 'tree' }]);
		f.post({ kind: 'loam.worker-view', code: 'self.x = 1;', context: {} }, [port]);
		f.post('loam.worker-handlers', [port]);
		expect(f.workers).toEqual([]);
	});

	it('P7-A3: the parent’s start runs the code in one worker and transfers it the app port alone, once for the frame’s life', () => {
		const f = frame();
		const port = { name: 'app' };
		f.post({ kind: 'loam.worker-handlers', code: 'self.x = 1;' }, [port]);
		f.post({ kind: 'loam.worker-handlers', code: 'self.y = 2;' }, [{ name: 'second' }]);
		expect(f.workers).toHaveLength(1);
		expect(f.blobs).toEqual([['self.x = 1;']]);
		expect(f.workers[0]?.url).toBe('blob:1');
		expect(f.workers[0]?.posted).toEqual([
			{ message: { kind: 'loam.worker-handlers' }, transfer: [port] },
		]);
	});
});
