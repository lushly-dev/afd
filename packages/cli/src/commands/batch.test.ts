import type { McpClient } from '@lushly-dev/afd-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	requireClient: vi.fn(),
	getClient: vi.fn().mockReturnValue(null),
	setClient: vi.fn(),
}));

vi.mock('../connection.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../connection.js')>()),
	...mocks,
}));

import { createCli } from '../cli.js';

describe('afd batch --atomic (#276)', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
	});

	it('omits atomic from BatchOptions when --atomic is not passed', async () => {
		const batch = vi.fn().mockResolvedValue({
			success: true,
			results: [],
			summary: { total: 1, successCount: 1, failureCount: 0, skippedCount: 0 },
			timing: { totalMs: 1, averageMs: 1, startedAt: 's', completedAt: 'c' },
			confidence: 1,
			reasoning: 'Executed 1 command: all succeeded',
		});
		mocks.requireClient.mockResolvedValue({ batch } as unknown as McpClient);
		vi.spyOn(console, 'log').mockImplementation(() => undefined);

		await createCli().parseAsync(
			['batch', '[{"command":"todo-create","input":{"title":"x"}}]', '--format', 'json'],
			{ from: 'user' }
		);

		expect(batch).toHaveBeenCalledWith(
			[{ id: 'cmd-0', command: 'todo-create', input: { title: 'x' } }],
			expect.not.objectContaining({ atomic: true })
		);
	});

	it('passes atomic: true with --atomic and renders rollback summary in text mode', async () => {
		const batch = vi.fn().mockResolvedValue({
			success: false,
			results: [],
			summary: {
				total: 2,
				successCount: 1,
				failureCount: 1,
				skippedCount: 0,
				atomic: true,
				rolledBack: 0,
				notRolledBack: ['cmd-0'],
			},
			timing: { totalMs: 5, averageMs: 2.5, startedAt: 's', completedAt: 'c' },
			confidence: 0,
			reasoning: 'Atomic batch failed at cmd-1: rolled back 0 prior, 1 not rolled back (cmd-0)',
			error: { code: 'CONFLICT', message: 'boom', suggestion: 'reconcile' },
		});
		mocks.requireClient.mockResolvedValue({ batch } as unknown as McpClient);
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

		await createCli().parseAsync(
			[
				'batch',
				'[{"command":"todo-create","input":{}},{"command":"todo-fail","input":{}}]',
				'--atomic',
			],
			{ from: 'user' }
		);

		expect(batch).toHaveBeenCalledWith(
			[
				{ id: 'cmd-0', command: 'todo-create', input: {} },
				{ id: 'cmd-1', command: 'todo-fail', input: {} },
			],
			expect.objectContaining({ atomic: true })
		);
		const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
		expect(output).toContain('Atomic:');
		expect(output).toContain('Rolled back: 0');
		expect(output).toContain('Not rolled back:');
		expect(output).toContain('cmd-0');
		expect(process.exitCode).toBeGreaterThan(0);
	});
});

describe('afd batch numeric options (#6072)', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
	});

	/** The options `afd batch` sends, or 'refused' when it exits with a usage error. */
	async function batchOptions(...flags: string[]) {
		const batch = vi.fn().mockResolvedValue({
			success: true,
			results: [],
			summary: { total: 1, successCount: 1, failureCount: 0, skippedCount: 0 },
			timing: { totalMs: 1, averageMs: 1, startedAt: 's', completedAt: 'c' },
		});
		mocks.requireClient.mockResolvedValue({ batch } as unknown as McpClient);
		vi.spyOn(console, 'log').mockImplementation(() => undefined);
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('exit');
		});
		const cli = createCli();
		const quiet = (command: typeof cli) => {
			command.exitOverride();
			for (const child of command.commands) quiet(child as typeof cli);
		};
		quiet(cli);
		try {
			await cli.parseAsync(['batch', '[{"command":"item-get"}]', '--format', 'json', ...flags], {
				from: 'user',
			});
		} catch {
			return 'refused';
		}
		return batch.mock.lastCall?.[1];
	}

	it('sends a plain number as given (control)', async () => {
		expect(await batchOptions('--timeout', '5000', '--parallel', '2')).toMatchObject({
			timeout: 5000,
			parallelism: 2,
		});
	});

	it.each([
		['--timeout', '5s'],
		['--timeout', 'abc'],
		['--parallel', 'four'],
		['--timeout', '-5'],
		['--timeout', '0'],
		['--timeout', '1.5'],
		['--timeout', '2147483648'],
		['--parallel', '-2'],
		['--parallel', '0'],
		['--parallel', '2.5'],
	])('refuses %s %s', async (flag, value) => {
		expect(await batchOptions(flag, value)).toBe('refused');
	});
});
