import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initializeCore } from '@lushly-dev/violet-afd';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabases, createCLI } from './cli.js';

describe('violet docs --output', () => {
	let dir: string;
	let file: string;

	beforeAll(() => initializeCore());

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'violet-docs-'));
		file = path.join(dir, 'commands.md');
		vi.spyOn(console, 'log').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		closeDatabases();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const docs = (...flags: string[]) =>
		createCLI(true).parseAsync(['node', 'violet', '--memory', ...flags, 'docs', '-o', file]);

	it('writes the file', async () => {
		await docs();
		expect(fs.existsSync(file)).toBe(true);
	});

	it('writes the file under --json too', async () => {
		await docs('--json');
		expect(fs.existsSync(file), 'violet --json docs -o wrote no file').toBe(true);
	});

	it('writes the reported markdown into a new directory under --agent', async () => {
		file = path.join(dir, 'nested', 'commands.md');
		await docs('--agent');
		const result = JSON.parse(vi.mocked(console.log).mock.calls[0][0]);
		expect(result.data.outputPath).toBe(file);
		expect(fs.readFileSync(file, 'utf8')).toBe(result.data.markdown);
	});

	it('reports a failed write without printing success', async () => {
		const previous = process.exitCode;
		try {
			file = dir;
			vi.spyOn(console, 'error').mockImplementation(() => {});
			await docs('--json');
			expect(process.exitCode).toBe(1);
			expect(console.error).toHaveBeenCalled();
			expect(console.log).not.toHaveBeenCalled();
		} finally {
			process.exitCode = previous;
		}
	});
});
