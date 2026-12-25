/** CliWrapper timeouts against real processes, where the CLI is a script that starts another one. */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CliWrapper } from './cli-wrapper.js';

const TIMEOUT_MS = 2500;
const HOLD_MS = 12_000;
const windows = process.platform === 'win32';

describe('the CliWrapper timeout', () => {
	let dir: string;
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'afd-cli-wrapper-'));
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(async () => {
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
	});

	/** A CLI shim that runs `source` in a second process, as an `npm` shim does. */
	async function writeShim(name: string, source: string): Promise<string> {
		const inner = join(dir, `${name}.cjs`);
		await writeFile(inner, source);
		const shim = join(dir, windows ? `${name}.cmd` : `${name}.sh`);
		const line = `"${process.execPath}" "${inner}"`;
		await writeFile(shim, windows ? `@${line}\r\n@exit /b 0\r\n` : `#!/bin/sh\n${line}\nexit 0\n`, {
			mode: 0o755,
		});
		return shim;
	}

	/** The process ids a script wrote, checked: `process.kill(0)` would signal this test's group. */
	function readPids(name: string): number[] {
		const pids = JSON.parse(readFileSync(join(dir, name), 'utf8')) as number[];
		for (const pid of pids) expect(pid).toBeGreaterThan(1);
		return pids;
	}

	/** Script source that writes `pids`, an array expression, to the file `name`. */
	function savePids(name: string, pids: string): string {
		return `require('node:fs').writeFileSync(${JSON.stringify(join(dir, name))}, JSON.stringify(${pids}));\n`;
	}

	const isGone = (pid: number) => expect(() => process.kill(pid, 0), `pid ${pid}`).toThrow('ESRCH');

	/** Off Linux the processes are listed by a helper, while the command is still running. */
	function listWithHelper(): void {
		if (!windows) vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
	}

	it('ends the process the command started, and the command, soon after the timeout', async () => {
		const cliPath = await writeShim(
			'holder',
			`${savePids('holder.json', '[process.ppid, process.pid]')}setTimeout(() => {}, ${HOLD_MS});\n`
		);

		const result = await new CliWrapper({ cliPath, timeout: TIMEOUT_MS }).execute('todo-list');

		expect(result).toMatchObject({
			success: false,
			error: { message: expect.stringContaining(`Command timed out after ${TIMEOUT_MS}ms`) },
		});
		expect(result.durationMs, 'the wrapper returned late').toBeLessThan(TIMEOUT_MS + 2500);
		const pids = readPids('holder.json');
		await vi.waitFor(() => pids.forEach(isGone), { timeout: 2000 });
	}, 20_000);

	it('ends the process started by a command that stops when its input closes', async () => {
		listWithHelper();
		const cliPath = await writeShim(
			'reader',
			`const { spawn } = require('node:child_process');
const inner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${HOLD_MS})'], { stdio: 'ignore' });
${savePids('reader.json', '[inner.pid]')}process.stdin.resume().on('close', () => process.exit(0));
`
		);

		await new CliWrapper({ cliPath, timeout: TIMEOUT_MS }).execute('todo-list');

		const pids = readPids('reader.json');
		await vi.waitFor(() => pids.forEach(isGone), { timeout: 2000 });
	}, 20_000);

	it('reports the timeout only once the command has ended', async () => {
		listWithHelper();
		const cliPath = await writeShim(
			'reported',
			`${savePids('reported.json', '[process.ppid]')}setTimeout(() => {}, ${HOLD_MS});\n`
		);

		await new CliWrapper({ cliPath, timeout: TIMEOUT_MS }).execute('todo-list');

		// No wait: a caller that calls process.exit() here must not leave the command running.
		readPids('reported.json').forEach(isGone);
	}, 20_000);

	it('lets the caller exit while a process it could not find still holds the output', async () => {
		// The detached process outlives its parent, so nothing links it to the command any more.
		const cliPath = await writeShim(
			'launcher',
			`const { spawn } = require('node:child_process');
const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${HOLD_MS})'], { detached: true, stdio: 'inherit' });
holder.unref();
${savePids('detached.json', '[holder.pid]')}`
		);
		const caller = join(dir, 'caller.mjs');
		await writeFile(
			caller,
			`import { registerHooks } from 'node:module';
// Run the TypeScript source: its relative imports name the compiled .js files.
registerHooks({
	resolve(specifier, context, next) {
		const source = specifier.startsWith('.') && context.parentURL?.endsWith('.ts');
		return next(source ? specifier.replace(/\\.js$/, '.ts') : specifier, context);
	},
});
const { CliWrapper } = await import(${JSON.stringify(new URL('./cli-wrapper.ts', import.meta.url).href)});
const result = await new CliWrapper({ cliPath: ${JSON.stringify(cliPath)}, timeout: ${TIMEOUT_MS} }).execute('todo-list');
console.log(JSON.stringify({ message: result.error?.message, at: Date.now() }));
`
		);

		try {
			const { output, exitedAt } = await new Promise<{ output: string; exitedAt: number }>(
				(resolve, reject) => {
					execFile(process.execPath, [caller], { timeout: HOLD_MS - 1000 }, (error, stdout) => {
						if (error) reject(error);
						else resolve({ output: stdout, exitedAt: Date.now() });
					});
				}
			);
			const reported = JSON.parse(output) as { message: string; at: number };
			expect(reported.message).toContain(`Command timed out after ${TIMEOUT_MS}ms`);
			expect(exitedAt - reported.at, 'the caller could not exit').toBeLessThan(3000);
			// The holder is still running, so only the released pipes can have let the caller go.
			for (const pid of readPids('detached.json')) process.kill(pid, 0);
		} finally {
			if (existsSync(join(dir, 'detached.json'))) {
				for (const pid of readPids('detached.json')) process.kill(pid, 'SIGKILL');
			}
		}
	}, 20_000);

	it('leaves a command that finishes in time as it was', async () => {
		const cliPath = await writeShim(
			'quick',
			`console.log(JSON.stringify({ success: true, data: { ok: 1 } }));\n`
		);

		const result = await new CliWrapper({ cliPath, timeout: 10_000 }).execute('todo-list');

		expect(result).toMatchObject({ success: true, result: { success: true, data: { ok: 1 } } });
	}, 20_000);
});
