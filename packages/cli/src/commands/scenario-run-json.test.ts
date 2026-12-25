import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connected = vi.hoisted(() => ({
	call: async () => ({ success: true, data: { ok: true } }),
	disconnect: async () => undefined,
}));

vi.mock('../connection.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../connection.js')>()),
	connectWithAuth: async () => ({ client: connected, usedOAuth: false, hasRefreshToken: false }),
}));

import { createCli } from '../cli.js';

const VALID = `name: Create a todo
description: Creates one todo
job: create-todo
tags: [smoke]
steps:
  - command: todo-create
    input: { title: Milk }
    expect: { success: true }
`;

describe('afd scenario run --json', () => {
	let directory: string;
	let stdout: string[];

	const run = (...args: string[]) => createCli().exitOverride().parseAsync(args, { from: 'user' });

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'afd-scenario-output-'));
		stdout = [];
		vi.spyOn(console, 'log').mockImplementation((...parts) => {
			stdout.push(parts.join(' ').replaceAll(directory, '<folder>'));
		});
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(directory, { recursive: true, force: true });
	});

	it('prints one JSON document when every file parses', async () => {
		await writeFile(join(directory, 'good.scenario.yaml'), VALID);

		await run('scenario', 'run', directory, '--server', 'http://127.0.0.1:1/mcp', '--json');

		expect(JSON.parse(stdout.join('\n')).summary.passedScenarios).toBe(1);
	});

	it('prints only JSON when one file does not parse', async () => {
		await writeFile(join(directory, 'good.scenario.yaml'), VALID);
		await writeFile(join(directory, 'broken.scenario.yaml'), 'name: [unclosed\n');

		await run('scenario', 'run', directory, '--server', 'http://127.0.0.1:1/mcp', '--json');

		expect(stdout.filter((line) => !line.startsWith('{'))).toEqual([]);
	});

	it('lists the files that do not parse in the report', async () => {
		await writeFile(join(directory, 'good.scenario.yaml'), VALID);
		await writeFile(join(directory, 'broken.scenario.yaml'), 'name: [unclosed\n');

		await run('scenario', 'run', directory, '--server', 'http://127.0.0.1:1/mcp', '--json');

		const report = JSON.parse(stdout.join('\n'));
		expect(report.summary.passedScenarios).toBe(1);
		expect(report.parseErrors).toEqual([
			{
				path: expect.stringContaining('broken.scenario.yaml'),
				error: expect.stringContaining('YAML parse error'),
			},
		]);
	});

	it('prints a JSON failure when no file parses', async () => {
		await writeFile(join(directory, 'broken.scenario.yaml'), 'name: [unclosed\n');

		await run('scenario', 'run', directory, '--server', 'http://127.0.0.1:1/mcp', '--json');

		const result = JSON.parse(stdout.join('\n'));
		expect(result.success).toBe(false);
		expect(result.error.code).toBe('PARSE_ERROR');
		expect(result.error.details.parseErrors).toHaveLength(1);
		// The first call: the mock returns, so the run goes on to its catch-all, which also exits 1.
		expect(process.exit).toHaveBeenNthCalledWith(1, 1);
	});

	it('still warns about a file that does not parse in text output', async () => {
		await writeFile(join(directory, 'good.scenario.yaml'), VALID);
		await writeFile(join(directory, 'broken.scenario.yaml'), 'name: [unclosed\n');

		await run('scenario', 'run', directory, '--server', 'http://127.0.0.1:1/mcp');

		expect(stdout.join('\n')).toContain('broken.scenario.yaml: YAML parse error');
	});
});
