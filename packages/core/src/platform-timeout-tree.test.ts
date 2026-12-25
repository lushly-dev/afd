import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ExecErrorCode, exec } from './platform.js';

const HOLD_MS = 4000;
const windows = process.platform === 'win32';

/** A script that starts one more process sharing its output, as an `npm` shim does. */
describe('the exec timeout', () => {
	let dir: string;
	let sleeper: string;
	let shim: string;
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'afd-exec-'));
		sleeper = join(dir, 'sleeper.cjs');
		await writeFile(sleeper, `setTimeout(() => {}, ${HOLD_MS});\n`);
		shim = join(dir, windows ? 'shim.cmd' : 'shim.sh');
		await writeFile(
			shim,
			windows
				? `@"${process.execPath}" "${sleeper}"\r\n@exit /b 0\r\n`
				: `"${process.execPath}" "${sleeper}"\nexit 0\n`
		);
	});
	afterAll(async () => {
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
	});

	it('control: ends a command with no child of its own', async () => {
		const result = await exec([process.execPath, sleeper], { timeout: 500 });
		expect(result.errorCode).toBe(ExecErrorCode.TIMEOUT);
		expect(result.durationMs).toBeLessThan(HOLD_MS - 1000);
	}, 15_000);

	it('ends a script that started another process', async () => {
		const result = await exec(windows ? [shim] : ['sh', shim], { timeout: 500 });
		expect(result.errorCode).toBe(ExecErrorCode.TIMEOUT);
		expect(
			result.durationMs,
			'exec answered only when the inner process ended on its own'
		).toBeLessThan(HOLD_MS - 1000);
	}, 15_000);

	it('ends the inner process too when the output limit stops a script', async () => {
		const writer = join(dir, 'writer.cjs');
		await writeFile(
			writer,
			`console.log(process.pid + '\\n' + 'x'.repeat(1000));\nsetTimeout(() => {}, ${HOLD_MS});\n`
		);
		const script = join(dir, windows ? 'writer.cmd' : 'writer.sh');
		const line = `"${process.execPath}" "${writer}"`;
		await writeFile(script, windows ? `@${line}\r\n@exit /b 0\r\n` : `${line}\nexit 0\n`);

		const result = await exec(windows ? [script] : ['sh', script], { maxOutputBytes: 100 });
		expect(result.errorCode).toBe(ExecErrorCode.OUTPUT_LIMIT_EXCEEDED);
		expect(result.durationMs).toBeLessThan(HOLD_MS - 1000);
		const innerPid = Number.parseInt(result.stdout, 10);
		expect(innerPid).toBeGreaterThan(0);
		await vi.waitFor(() => expect(() => process.kill(innerPid, 0)).toThrow('ESRCH'));
	}, 15_000);

	it('returns while a process it cannot find still holds the output', async () => {
		const launcher = join(dir, 'launcher.cjs');
		await writeFile(
			launcher,
			`const { spawn } = require('node:child_process');
const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${HOLD_MS})'], { detached: true, stdio: 'inherit' });
holder.unref();
console.log(holder.pid);
`
		);
		const result = await exec([process.execPath, launcher], { timeout: 1000 });
		expect(result.errorCode).toBe(ExecErrorCode.TIMEOUT);
		expect(result.durationMs).toBeLessThan(HOLD_MS - 1000);
		// The holder outlived the launcher, so only the grace period can have ended the wait.
		process.kill(Number.parseInt(result.stdout, 10), 'SIGKILL');
	}, 15_000);
});
