/**
 * @fileoverview Every `violet cicd setup` refusal carries a suggestion, as the AFD contract asks
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initializeCore, registry } from '@lushly-dev/violet-afd';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabases, createCLI } from './cli.js';

let tmpDir: string;
let logs: string[];

beforeAll(() => {
	if (registry.list().length === 0) initializeCore();
});

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'violet-cicd-'));
	logs = [];
	vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
		logs.push(args.join(' '));
	});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
		throw new Error(`process.exit(${code})`);
	}) as never);
});

afterEach(() => {
	vi.restoreAllMocks();
	closeDatabases();
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<void> {
	await createCLI(true).parseAsync(['node', 'violet', '--memory', ...args]);
}

describe('cicd setup failures', () => {
	it.each([[['-p', 'gitlab']], [['-t', 'nope']], [['-n', 'a b']], [['--tokens-dir', '/abs']]])(
		'gives %j a suggestion',
		async (args) => {
			const outDir = path.join(tmpDir, 'wf');
			await expect(run('--json', 'cicd', 'setup', ...args, '-o', outDir)).rejects.toThrow(
				'process.exit(1)',
			);
			const result = JSON.parse(logs.join('\n'));
			expect(result).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
			expect(result.error.suggestion).toEqual(expect.any(String));
			expect(fs.existsSync(outDir)).toBe(false);
		},
	);
});
