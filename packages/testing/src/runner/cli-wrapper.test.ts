import { chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { CliWrapper } from './cli-wrapper.js';

const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-afd-cli.mjs');

describe('CliWrapper CLI contract', () => {
	beforeAll(() => chmodSync(fixturePath, 0o755));

	const wrapper = new CliWrapper({
		cliPath: fixturePath,
		serverUrl: 'http://test.example/mcp',
	});

	it('passes input as positional JSON and requests JSON output', async () => {
		const result = await wrapper.execute('todo-create', { title: 'From scenario' });
		expect(result).toMatchObject({
			success: true,
			result: { success: true, data: { title: 'From scenario' } },
		});
	});

	it('returns structured command failures', async () => {
		const result = await wrapper.execute('fail-command', { id: 'missing' });
		expect(result).toMatchObject({
			success: true,
			result: {
				success: false,
				error: { code: 'EXPECTED_FAILURE', suggestion: 'Retry' },
			},
		});
	});

	it('reports malformed JSON output', async () => {
		const result = await wrapper.execute('malformed', {});
		expect(result).toMatchObject({
			success: false,
			error: { type: 'parse_error', message: 'not json\n' },
		});
	});

	it('reads a multiline result between CLI messages, including braces in strings', async () => {
		const result = await wrapper.execute('with-messages', {});
		expect(result).toMatchObject({
			success: true,
			result: { success: true, data: { title: 'Use {name}' } },
		});
	});

	it('rejects multiple results instead of picking one', async () => {
		const result = await wrapper.execute('multiple-results', {});
		expect(result).toMatchObject({
			success: false,
			error: { type: 'parse_error', message: expect.stringContaining('Failed to parse JSON') },
		});
	});

	it('omits --transport by default so the CLI infers transport from serverUrl', async () => {
		const result = await wrapper.execute('echo-args', {});
		expect(result).toMatchObject({
			success: true,
			result: {
				success: true,
				data: {
					args: ['call', 'echo-args', '--connect', 'http://test.example/mcp', '--format', 'json'],
				},
			},
		});
	});

	it.each(['http', 'sse'] as const)(
		'passes an explicit %s transport through to the CLI',
		async (transport) => {
			const explicit = new CliWrapper({
				cliPath: fixturePath,
				serverUrl: 'http://test.example/mcp',
				transport,
			});
			const result = await explicit.execute('echo-args', {});
			expect(result).toMatchObject({
				success: true,
				result: {
					success: true,
					data: {
						args: [
							'call',
							'echo-args',
							'--connect',
							'http://test.example/mcp',
							'--transport',
							transport,
							'--format',
							'json',
						],
					},
				},
			});
		}
	);

	it('updates and clears transport through configure()', async () => {
		const configurable = new CliWrapper({
			cliPath: fixturePath,
			serverUrl: 'http://test.example/mcp',
		});

		configurable.configure({ transport: 'http' });
		expect(await configurable.execute('echo-args', {})).toMatchObject({
			success: true,
			result: {
				success: true,
				data: {
					args: [
						'call',
						'echo-args',
						'--connect',
						'http://test.example/mcp',
						'--transport',
						'http',
						'--format',
						'json',
					],
				},
			},
		});

		// Unrelated updates keep the configured transport.
		configurable.configure({ verbose: false });
		expect(await configurable.execute('echo-args', {})).toMatchObject({
			success: true,
			result: {
				success: true,
				data: {
					args: [
						'call',
						'echo-args',
						'--connect',
						'http://test.example/mcp',
						'--transport',
						'http',
						'--format',
						'json',
					],
				},
			},
		});

		// Explicit undefined clears back to CLI URL inference.
		configurable.configure({ transport: undefined });
		expect(await configurable.execute('echo-args', {})).toMatchObject({
			success: true,
			result: {
				success: true,
				data: {
					args: ['call', 'echo-args', '--connect', 'http://test.example/mcp', '--format', 'json'],
				},
			},
		});
	});

	it('does not time out immediately when timeout exceeds 2^31 - 1 ms', async () => {
		const result = await wrapper.execute(
			'todo-create',
			{ title: 'Long timeout' },
			{ timeout: 2_147_483_648 }
		);
		expect(result).toMatchObject({
			success: true,
			result: { success: true, data: { title: 'Long timeout' } },
		});
	});
});
