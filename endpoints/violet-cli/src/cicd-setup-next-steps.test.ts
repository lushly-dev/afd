/**
 * @fileoverview What `violet cicd setup` tells a project to do next about its tokens directories (#3634)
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

describe('cicd setup next steps', () => {
	it('says where to keep node files: the project directories, not an installed package', async () => {
		const outDir = path.join(tmpDir, 'wf');
		await run(
			'--json',
			'cicd',
			'setup',
			'-t',
			'validate',
			'-o',
			outDir,
			'-n',
			'brand',
			'--tokens-dir',
			'tokens,node_modules/@acme/base/tokens',
		);
		const many = JSON.parse(logs.join('\n')).data.nextSteps.join('\n');
		expect(many).toContain('Keep one DTCG file per node in tokens/, each naming its parent');
		expect(many).toContain('(a parent may be in any of the tokens directories)');
		expect(many).toContain('violet --from tokens,node_modules/@acme/base/tokens cicd validate');

		logs.length = 0;
		await run('--json', 'cicd', 'setup', '-t', 'validate', '-o', outDir, '-n', 'brand', '--force');
		const one = JSON.parse(logs.join('\n')).data.nextSteps.join('\n');
		expect(one).toContain('Keep one DTCG file per node in tokens/, each naming its parent');
		expect(one).not.toContain('a parent may be in any');
	});
});
