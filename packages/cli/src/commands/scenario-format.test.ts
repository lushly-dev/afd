import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({
	callSucceeds: true,
	calls: 0,
	connectError: undefined as Error | undefined,
	listError: undefined as Error | undefined,
	tools: [] as unknown[],
}));

vi.mock('../connection.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../connection.js')>()),
	connectWithAuth: async () => {
		if (server.connectError) throw server.connectError;
		return {
			client: {
				call: async () => {
					server.calls += 1;
					return server.callSucceeds
						? { success: true, data: { ok: true } }
						: { success: false, error: { code: 'BROKEN', message: 'It broke' } };
				},
				refreshTools: async () => {
					if (server.listError) throw server.listError;
					return server.tools;
				},
				disconnect: async () => undefined,
			},
			usedOAuth: false,
			hasRefreshToken: false,
		};
	},
}));

import { createCli } from '../cli.js';

const SCENARIO = `name: Create a todo
description: Creates one todo
job: create-todo
tags: [smoke]
steps:
  - command: todo-create
    input: { title: Milk }
    expect: { success: true }
`;
const BROKEN = 'name: [unclosed\n';
const URL = 'http://127.0.0.1:1/mcp';

interface Outcome {
	code: number;
	stdout: string;
	stderr: string;
	/** What spinners wrote, past console.error. */
	progress: string;
}

/** Thrown by `process.exit`, so nothing after it runs. */
class Exited extends Error {}

describe('afd scenario output format', () => {
	let directory: string;
	let good: string;
	let broken: string;

	/** Run the CLI with `AFD_FORMAT` set to `format`, up to the first `process.exit`. */
	async function run(format: string | undefined, ...args: string[]): Promise<Outcome> {
		const out: string[] = [];
		const err: string[] = [];
		const progress: string[] = [];
		let exit: number | undefined;
		vi.stubEnv('AFD_FORMAT', format);
		process.exitCode = undefined;
		vi.spyOn(console, 'log').mockImplementation((...parts) => {
			if (exit === undefined) out.push(parts.join(' '));
		});
		// The terminal reporter writes past console.log.
		vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
			if (exit === undefined) out.push(String(chunk));
			return true;
		});
		vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
			if (exit === undefined) progress.push(String(chunk));
			return true;
		});
		vi.spyOn(console, 'error').mockImplementation((...parts) => {
			if (exit === undefined) err.push(parts.join(' '));
		});
		vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			exit ??= code ?? 0;
			throw new Exited();
		}) as never);
		try {
			await createCli().exitOverride().parseAsync(args, { from: 'user' });
		} catch (error) {
			if (!(error instanceof Exited)) throw error;
		}
		const code = exit ?? Number(process.exitCode ?? 0);
		process.exitCode = undefined;
		return { code, stdout: out.join('\n'), stderr: err.join('\n'), progress: progress.join('') };
	}

	/** The one `CommandResult` a run printed, with nothing on stderr. */
	function commandResult({ stdout, stderr, progress }: Outcome) {
		const result = JSON.parse(stdout);
		expect(typeof result.success).toBe('boolean');
		expect(result).toHaveProperty(result.success ? 'data' : 'error.code');
		if (!result.success) expect(result.error.suggestion).toMatch(/\w/);
		expect(stderr + progress).toBe('');
		return result;
	}

	beforeEach(async () => {
		Object.assign(server, {
			callSucceeds: true,
			calls: 0,
			connectError: undefined,
			listError: undefined,
			tools: [],
		});
		directory = await mkdtemp(join(tmpdir(), 'afd-scenario-format-'));
		good = join(directory, 'good');
		broken = join(directory, 'broken');
		await mkdir(good);
		await mkdir(broken);
		await writeFile(join(good, 'a.scenario.yaml'), SCENARIO);
		await writeFile(join(broken, 'b.scenario.yaml'), BROKEN);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		await rm(directory, { recursive: true, force: true });
	});

	describe('with AFD_FORMAT=json', () => {
		it('run: a pass carries the report in data', async () => {
			const outcome = await run('json', 'scenario', 'run', good, '--server', URL);

			expect(outcome.code).toBe(0);
			const result = commandResult(outcome);
			expect(result.data.summary.passedScenarios).toBe(1);
			expect(result.warnings).toBeUndefined();
		});

		it('run: a pass warns about a file that was skipped', async () => {
			await writeFile(join(good, 'b.scenario.yaml'), BROKEN);

			const outcome = await run('json', 'scenario', 'run', good, '--server', URL);

			expect(outcome.code).toBe(0);
			const result = commandResult(outcome);
			expect(result.data.parseErrors).toHaveLength(1);
			expect(result.warnings).toEqual([
				expect.objectContaining({ message: expect.stringContaining('b.scenario.yaml') }),
			]);
		});

		it('run: --fail-on-parse-error fails with PARSE_ERROR when all parsed scenarios pass', async () => {
			await writeFile(join(good, 'b.scenario.yaml'), BROKEN);

			const outcome = await run(
				'json',
				'scenario',
				'run',
				good,
				'--server',
				URL,
				'--fail-on-parse-error'
			);

			expect(outcome.code).toBe(1);
			const result = commandResult(outcome);
			expect(result.error.code).toBe('PARSE_ERROR');
			expect(result.error.suggestion).toContain('parseErrors');
			expect(result.error.details.summary.passedScenarios).toBe(1);
			expect(result.error.details.parseErrors).toHaveLength(1);
		});

		it('run: --fail-on-parse-error keeps SCENARIO_FAILED and reports parse errors when a scenario also fails', async () => {
			await writeFile(join(good, 'b.scenario.yaml'), BROKEN);
			server.callSucceeds = false;

			const outcome = await run(
				'json',
				'scenario',
				'run',
				good,
				'--server',
				URL,
				'--fail-on-parse-error'
			);

			expect(outcome.code).toBe(1);
			const { error } = commandResult(outcome);
			expect(error.code).toBe('SCENARIO_FAILED');
			expect(error.message).toContain('failed to parse');
			expect(error.suggestion).toContain('parseErrors');
			expect(error.details.summary.failedScenarios).toBe(1);
			expect(error.details.parseErrors).toHaveLength(1);
		});

		it('run: a failed scenario is a failure with the report in details', async () => {
			server.callSucceeds = false;

			const outcome = await run('json', 'scenario', 'run', good, '--server', URL);

			expect(outcome.code).toBe(1);
			const { error } = commandResult(outcome);
			expect(error.code).toBe('SCENARIO_FAILED');
			expect(error.details.summary.failedScenarios).toBe(1);
		});

		it('run: no server exits 2, an unreachable one 3, and no files 1', async () => {
			const noServer = await run('json', 'scenario', 'run', good);
			expect(noServer.code).toBe(2);
			expect(commandResult(noServer).error.code).toBe('INVALID_COMMAND_ARGS');

			const noFiles = await run('json', 'scenario', 'run', join(directory, 'none'), '-s', URL);
			expect(noFiles.code).toBe(1);
			expect(commandResult(noFiles).error.code).toBe('NOT_FOUND');

			const unparsed = await run('json', 'scenario', 'run', broken, '-s', URL);
			expect(unparsed.code).toBe(1);
			expect(commandResult(unparsed).error.code).toBe('PARSE_ERROR');

			// The client's own code, as a refused connection carries it.
			server.connectError = Object.assign(new Error('fetch failed'), {
				code: 'ERA_NEGOTIATION_FAILED',
			});
			const refused = await run('json', 'scenario', 'run', good, '--server', URL);
			expect(refused.code).toBe(3);
			expect(commandResult(refused).error.code).toBe('CONNECTION_ERROR');
		});

		it('validate: a pass carries the report in data, a failure in details', async () => {
			const pass = await run('json', 'scenario', 'validate', good);
			expect(pass.code).toBe(0);
			expect(commandResult(pass).data).toMatchObject({ passed: true, validCount: 1 });

			const fail = await run('json', 'scenario', 'validate', broken);
			expect(fail.code).toBe(1);
			expect(commandResult(fail).error).toMatchObject({
				code: 'VALIDATION_FAILED',
				details: { passed: false, invalidCount: 1 },
			});
		});

		it('coverage: a pass carries the report in data, a failure in details', async () => {
			const pass = await run('json', 'scenario', 'coverage', good);
			expect(pass.code).toBe(0);
			expect(commandResult(pass).data).toMatchObject({ passed: true, scenarioCount: 1 });

			const args = ['scenario', 'coverage', good, '--commands', 'todo-delete', '--require-full'];
			const fail = await run('json', ...args);
			expect(fail.code).toBe(1);
			expect(commandResult(fail).error).toMatchObject({
				code: 'COVERAGE_FAILED',
				details: { passed: false, coverage: { uncovered: ['todo-delete'] } },
			});
		});

		it.each(['validate', 'coverage'])(
			'%s: a --commands file that is missing exits 2',
			async (name) => {
				const outcome = await run('json', 'scenario', name, good, '--commands', './missing.json');

				expect(outcome.code).toBe(2);
				const { error } = commandResult(outcome);
				expect(error.code).toBe('INVALID_COMMAND_ARGS');
				expect(error.message).toContain('missing.json');
			}
		);

		it('coverage: an unreachable server exits 3, and a failed listing 1', async () => {
			server.connectError = new Error('fetch failed');
			const refused = await run('json', 'scenario', 'coverage', good, '--server', URL);
			expect(refused.code).toBe(3);
			expect(commandResult(refused).error.code).toBe('CONNECTION_ERROR');

			server.connectError = new Error('HTTP 401');
			const unauthorized = await run('json', 'scenario', 'coverage', good, '--server', URL);
			expect(unauthorized.code).toBe(3);
			expect(commandResult(unauthorized).error).toMatchObject({
				code: 'UNAUTHORIZED',
				suggestion: expect.stringContaining('afd auth login'),
			});

			server.connectError = undefined;
			server.listError = new Error('listing broke');
			const listing = await run('json', 'scenario', 'coverage', good, '--server', URL);
			expect(listing.code).toBe(1);
			expect(commandResult(listing).error.message).toContain('listing broke');
		});

		it('coverage: an incomplete server listing suggests fixing it, not the scenarios', async () => {
			server.tools = [{ name: 'afd-discover', description: 'Discover', inputSchema: {} }];
			server.callSucceeds = false;

			const args = ['scenario', 'coverage', good, '--server', URL, '--fail-under', '0'];
			const outcome = await run('json', ...args);

			expect(outcome.code).toBe(1);
			const { error, warnings } = commandResult(outcome);
			expect(error.suggestion).toContain('--commands');
			expect(warnings).toEqual([expect.objectContaining({ code: 'DISCOVERY_INCOMPLETE' })]);
		});

		it('init: names the file it created', async () => {
			const file = join(directory, 'new', 'x.scenario.yaml');

			const outcome = await run('json', 'scenario', 'init', '--output', file);

			expect(outcome.code).toBe(0);
			expect(commandResult(outcome).data).toEqual({ created: true, path: file });
			expect(await readFile(file, 'utf8')).toContain('create-and-complete-todo');
		});

		it('init: an existing file is a failure', async () => {
			const file = join(good, 'a.scenario.yaml');

			const outcome = await run('json', 'scenario', 'init', '--output', file);

			expect(outcome.code).toBe(1);
			expect(commandResult(outcome).error.code).toBe('ALREADY_EXISTS');
		});

		it('init: any other write error is WRITE_FAILED, not the system code', async () => {
			// Longer than a file name may be, so the write fails for every user, root included.
			const file = join(directory, `${'x'.repeat(300)}.yaml`);

			const outcome = await run('json', 'scenario', 'init', '--output', file);

			expect(outcome.code).toBe(1);
			expect(commandResult(outcome).error.code).toBe('WRITE_FAILED');
		});

		// mkdir reports a file as the direct parent and one further up with different codes.
		it.each([['x.scenario.yaml'], ['deeper', 'x.scenario.yaml']])(
			'init: a parent that is a file is a failure with a suggestion (%s)',
			async (...rest) => {
				const file = join(good, 'a.scenario.yaml', ...rest);

				const outcome = await run('json', 'scenario', 'init', '--output', file);

				expect(outcome.code).toBe(1);
				const { error } = commandResult(outcome);
				expect(error.code).toBe('NOT_A_DIRECTORY');
				expect(error.suggestion).toContain('--output');
			}
		);
	});

	describe('with --json', () => {
		// The report wins over AFD_FORMAT=json: an explicit flag beats the environment's default.
		it.each([undefined, 'json'])('prints the bare report (AFD_FORMAT=%s)', async (format) => {
			const ran = await run(format, 'scenario', 'run', good, '--server', URL, '--json');
			expect(ran.code).toBe(0);
			expect(JSON.parse(ran.stdout).summary.passedScenarios).toBe(1);

			server.callSucceeds = false;
			const failed = await run(format, 'scenario', 'run', good, '--server', URL, '--json');
			expect(failed.code).toBe(1);
			expect(JSON.parse(failed.stdout).summary.failedScenarios).toBe(1);

			for (const [path, passed] of [
				[good, true],
				[broken, false],
			] as const) {
				const validated = await run(format, 'scenario', 'validate', path, '--json');
				expect(validated.code).toBe(passed ? 0 : 1);
				expect(JSON.parse(validated.stdout)).toHaveProperty('passed', passed);
				const covered = await run(format, 'scenario', 'coverage', path, '--json');
				expect(covered.code).toBe(passed ? 0 : 1);
				expect(JSON.parse(covered.stdout)).toHaveProperty('passed', passed);
			}
		});

		it('keeps its output and exit code when there is no report', async () => {
			const none = join(directory, 'none');
			const noFiles = await run(undefined, 'scenario', 'run', none, '-s', URL, '--json');
			expect(noFiles.code).toBe(1);
			expect(commandResult(noFiles).error).toMatchObject({
				code: 'NOT_FOUND',
				message: `No .scenario.yaml files found matching: ${none}`,
			});

			// With AFD_FORMAT=text, --json still wins for an empty folder.
			const empty = join(directory, 'empty');
			await mkdir(empty);
			const textAndJson = await run('text', 'scenario', 'run', empty, '-s', URL, '--json');
			expect(textAndJson.code).toBe(1);
			expect(commandResult(textAndJson).error.code).toBe('NOT_FOUND');

			// The client's own code, not the one AFD_FORMAT=json maps it to.
			server.connectError = Object.assign(new Error('fetch failed'), {
				code: 'ERA_NEGOTIATION_FAILED',
			});
			const refused = await run(undefined, 'scenario', 'run', good, '-s', URL, '--json');
			expect(refused.code).toBe(1);
			expect(JSON.parse(refused.stdout).error.code).toBe('ERA_NEGOTIATION_FAILED');

			const args = ['scenario', 'validate', good, '--commands', './missing.json', '--json'];
			expect(await run(undefined, ...args)).toMatchObject({
				code: 1,
				stdout: '',
				stderr: 'Error: Commands file not found: ./missing.json',
			});
		});

		it('with AFD_FORMAT=json, a failure that has no report is a CommandResult', async () => {
			const args = ['scenario', 'validate', good, '--commands', './missing.json', '--json'];
			const outcome = await run('json', ...args);

			expect(outcome.code).toBe(2);
			expect(commandResult(outcome).error.code).toBe('INVALID_COMMAND_ARGS');
		});

		it('run: --fail-on-parse-error exits 1 on a broken file while still running and reporting the good one', async () => {
			await writeFile(join(good, 'b.scenario.yaml'), BROKEN);

			const defaultRun = await run(undefined, 'scenario', 'run', good, '--server', URL, '--json');
			expect(defaultRun.code).toBe(0);
			expect(server.calls).toBe(1);
			expect(defaultRun.stderr + defaultRun.progress).toBe('');
			const defaultReport = JSON.parse(defaultRun.stdout);
			expect(defaultReport.summary.passedScenarios).toBe(1);
			expect(defaultReport.parseErrors).toHaveLength(1);

			server.calls = 0;

			const strictRun = await run(
				undefined,
				'scenario',
				'run',
				good,
				'--server',
				URL,
				'--json',
				'--fail-on-parse-error'
			);
			expect(strictRun.code).toBe(1);
			expect(server.calls).toBe(1);
			expect(strictRun.stderr + strictRun.progress).toBe('');
			const strictReport = JSON.parse(strictRun.stdout);
			expect(strictReport.summary.passedScenarios).toBe(1);
			expect(strictReport.parseErrors).toEqual([
				{
					path: expect.stringContaining('b.scenario.yaml'),
					error: expect.stringContaining('YAML parse error'),
				},
			]);
		});

		it('run: --fail-on-parse-error exits 0 when every file parses', async () => {
			const outcome = await run(
				undefined,
				'scenario',
				'run',
				good,
				'--server',
				URL,
				'--json',
				'--fail-on-parse-error'
			);
			expect(outcome.code).toBe(0);
			expect(JSON.parse(outcome.stdout).summary.passedScenarios).toBe(1);
		});
	});

	it('with AFD_FORMAT=text, uses the shared exit codes and suggests a fix on stderr', async () => {
		const missing = ['scenario', 'validate', good, '--commands', './missing.json'];
		const file = join(good, 'a.scenario.yaml', 'x.scenario.yaml');
		for (const [args, code] of [
			[missing, 2],
			[[...missing, '--json'], 2],
			[['scenario', 'init', '--output', file], 1],
		] as const) {
			const outcome = await run('text', ...args);
			expect(outcome).toMatchObject({ code, stdout: '' });
			expect(outcome.stderr).toMatch(/\nSuggestion: \w/);
		}
	});

	describe('with neither', () => {
		it('prints text and exits 0 on a pass', async () => {
			const ran = await run(undefined, 'scenario', 'run', good, '--server', URL);
			expect(ran.code).toBe(0);
			expect(ran.stdout).toContain('All scenarios passed!');

			const validated = await run(undefined, 'scenario', 'validate', good);
			expect(validated.code).toBe(0);
			expect(validated.stdout).toContain('All 1 scenario(s) are valid!');

			const covered = await run(undefined, 'scenario', 'coverage', good);
			expect(covered.code).toBe(0);
			expect(covered.stdout).toContain('Scenario Coverage Report');

			const file = join(directory, 'new.scenario.yaml');
			const created = await run(undefined, 'scenario', 'init', '--output', file);
			expect(created.code).toBe(0);
			expect(created.stdout).toContain(`Created sample scenario: ${file}`);
		});

		it('prints the same text and exits 1 on every failure', async () => {
			const none = join(directory, 'none');
			expect(await run(undefined, 'scenario', 'run', none, '-s', URL)).toMatchObject({
				code: 1,
				stdout: '',
				stderr: `Error: No .scenario.yaml files found matching: ${none}`,
			});
			expect((await run(undefined, 'scenario', 'validate', broken)).code).toBe(1);
			expect((await run(undefined, 'scenario', 'coverage', broken)).code).toBe(1);

			server.connectError = new Error('fetch failed');
			expect(await run(undefined, 'scenario', 'coverage', good, '-s', URL)).toMatchObject({
				code: 1,
				stdout: '',
				stderr: 'Error: fetch failed',
			});

			const file = join(good, 'a.scenario.yaml', 'x.scenario.yaml');
			const parentIsFile = await run(undefined, 'scenario', 'init', '--output', file);
			expect(parentIsFile.code).toBe(1);
			expect(parentIsFile.stdout).toBe('');
			expect(parentIsFile.stderr).toMatch(/^Error: Failed to create scenario file\n/);
		});

		it('run: --fail-on-parse-error exits 1 on a broken file with a suggestion, running the good scenario both times', async () => {
			await writeFile(join(good, 'b.scenario.yaml'), BROKEN);

			const defaultRun = await run(undefined, 'scenario', 'run', good, '--server', URL);
			expect(defaultRun.code).toBe(0);
			expect(server.calls).toBe(1);
			expect(defaultRun.stdout).toContain('b.scenario.yaml: YAML parse error');
			expect(defaultRun.stdout).toContain('All scenarios passed!');

			server.calls = 0;

			const strictRun = await run(
				undefined,
				'scenario',
				'run',
				good,
				'--server',
				URL,
				'--fail-on-parse-error'
			);
			expect(strictRun.code).toBe(1);
			expect(server.calls).toBe(1);
			expect(strictRun.stdout).toContain('b.scenario.yaml: YAML parse error');
			expect(strictRun.stdout).toContain('All scenarios passed!');
			expect(strictRun.stderr).toContain('failed to parse');
			expect(strictRun.stderr).toMatch(/\nSuggestion: \w/);
		});

		it('run: --fail-on-parse-error exits 0 in text mode when every file parses', async () => {
			const outcome = await run(
				undefined,
				'scenario',
				'run',
				good,
				'--server',
				URL,
				'--fail-on-parse-error'
			);
			expect(outcome.code).toBe(0);
			expect(outcome.stdout).toContain('All scenarios passed!');
		});
	});
});
