/**
 * End-to-end tests: spawn the built CLI against a real AFD MCP server.
 *
 * Nothing is mocked here. The client, both transports, process lifetime and
 * exit codes are all real, so these tests catch the bugs that the mocked unit
 * tests cannot (a CLI that never exits, a validator that runs mutations).
 *
 * The CLI runs from `dist/bin.js`. The Vitest global setup rebuilds it when it
 * is older than `src`, and `beforeAll` fails with a clear message if the CLI or
 * a workspace package it runs on is still stale.
 */

import { spawn } from 'node:child_process';
import { chmodSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpClient } from '@lushly-dev/afd-client';
import { createMcpHandler, defineCommand, failure, success } from '@lushly-dev/afd-server';
import { CliWrapper, ScenarioExecutor } from '@lushly-dev/afd-testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CLI_PACKAGE_DIR, staleOutputs, WORKSPACE_DEPENDENCIES } from '../vitest.global-setup.js';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

/** A one-shot command that is still running after this long is treated as hung. */
const EXIT_DEADLINE_MS = 30_000;

const calls = {
	ping: [] as unknown[],
	/** The idempotency key each health-ping call carried, from its `_meta`. */
	pingKeys: [] as unknown[],
	reset: 0,
	unmarked: 0,
};

const ESC = '\x1b';
const BEL = '\x07';
const DEL = '\x7f';
/** Window title (OSC 0), hidden hyperlink (OSC 8), cursor up + erase line (CSI), 8-bit CSI/OSC/ST, DEL. */
const hostile = (label: string) =>
	`${ESC}]0;pwned${BEL}${ESC}]8;;https://evil.example${ESC}\\${label}${ESC}]8;;${ESC}\\${ESC}[2A${ESC}[2K\x9b1m\x9d0;pwned\x9c${DEL}`;

const commands = [
	defineCommand({
		name: 'health-ping',
		description: 'Report that the server is reachable',
		category: 'health',
		mutation: false,
		input: z.object({ echo: z.string().optional() }),
		examples: [{ title: 'Echo a value', input: { echo: 'hello' } }],
		expose: { mcp: true },
		async handler(input, context) {
			calls.ping.push(input);
			calls.pingKeys.push(context.idempotencyKey);
			return success({ pong: true, echo: input.echo ?? null }, { reasoning: 'Server is up' });
		},
	}),
	defineCommand({
		name: 'health-score',
		description: 'Return a score with an out-of-range confidence value',
		category: 'health',
		mutation: false,
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			return success({ score: 42 }, { confidence: 1.5, reasoning: 'Overconfident on purpose' });
		},
	}),
	defineCommand({
		name: 'health-slow',
		description: 'Finish after a short delay',
		category: 'health',
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			await new Promise((resolve) => setTimeout(resolve, 250));
			return success({ finished: true });
		},
	}),
	defineCommand({
		name: 'slow-write',
		description: 'A write that outlasts a short client timeout',
		category: 'slow',
		mutation: true,
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			return success({ written: true });
		},
	}),
	defineCommand({
		name: 'slow-read',
		description: 'A read that outlasts a short client timeout',
		category: 'slow',
		mutation: false,
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			return success({ read: true });
		},
	}),
	defineCommand({
		name: 'evil-echo',
		description: hostile('Echo text back'),
		category: 'evil',
		mutation: false,
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			return success(hostile('string-data'), {
				reasoning: hostile('reasoning'),
				warnings: [{ code: 'EVIL', message: hostile('warning') }],
			});
		},
	}),
	defineCommand({
		name: 'evil-fail',
		description: 'Fail with hostile error text',
		category: 'evil',
		mutation: false,
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			return failure({ code: 'EVIL', message: hostile('message'), suggestion: hostile('advice') });
		},
	}),
	defineCommand({
		name: 'db-reset',
		description: 'Delete every record in the database',
		category: 'db',
		mutation: true,
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			calls.reset++;
			return success({ reset: true });
		},
	}),
	defineCommand({
		name: 'db-unmarked',
		description: 'Command without mutation metadata',
		category: 'db',
		input: z.object({}),
		expose: { mcp: true },
		async handler() {
			calls.unmarked++;
			return success({ ran: true });
		},
	}),
];

interface CliRun {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

let server: Server;
let dispose: () => void;
let baseUrl: string;
let configHome: string;
/** When set, the server answers 401 to any request without this Authorization header. */
let requiredAuth: string | null = null;

/** Run the built CLI with an isolated config directory. */
function runCli(
	args: string[],
	input = '',
	env: Record<string, string> = {},
	slowReader = false
): Promise<CliRun> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BIN, ...args], {
			env: {
				...process.env,
				// Conf resolves its directory from these (Linux, macOS, Windows),
				// so the user's real config is never read or written.
				HOME: configHome,
				USERPROFILE: configHome,
				XDG_CONFIG_HOME: configHome,
				APPDATA: configHome,
				FORCE_COLOR: '0',
				NO_COLOR: '1',
				AFD_HEADERS: '',
				...env,
			},
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		if (slowReader) {
			child.stdout.once('data', () => {
				child.stdout.pause();
				setTimeout(() => child.stdout.resume(), 100);
			});
		}
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill('SIGKILL');
		}, EXIT_DEADLINE_MS);
		child.once('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr, timedOut });
		});
		child.stdin.end(input);
	});
}

/** Assert that the CLI exited on its own with the expected code. */
function expectExit(run: CliRun, code: number): void {
	const transcript = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
	expect(run.timedOut, `CLI still running after ${EXIT_DEADLINE_MS}ms\n${transcript}`).toBe(false);
	expect(run.code, transcript).toBe(code);
}

/**
 * Assert that server text reached the terminal without any control character
 * (JSON-rendered values may still show the escapes as inert `\u001b` text).
 */
function expectTerminalSafe(run: CliRun, ...labels: string[]): void {
	const output = run.stdout + run.stderr;
	for (const control of [ESC, BEL, DEL, '\x9b', '\x9c', '\x9d']) {
		expect(
			output,
			`control character ${JSON.stringify(control)} reached the terminal`
		).not.toContain(control);
	}
	for (const label of labels) expect(output).toContain(label);
}

/** Assert JSON mode emits a parseable terminal error chunk. */
function expectJsonStreamFailure(run: CliRun, code: string): void {
	const chunks = run.stdout
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line) as { type: string; error?: { code: string } });
	expect(chunks.at(-1)).toMatchObject({ type: 'error', error: { code } });
	expect(run.stderr).toBe('');
}

/** The CLI's config file inside the isolated config directory. */
function configFile(): string {
	const found = readdirSync(configHome, { recursive: true, encoding: 'utf8' }).find((file) =>
		file.endsWith('config.json')
	);
	if (!found) throw new Error(`No config.json under ${configHome}`);
	return join(configHome, found);
}

async function savedConfig(): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile(configFile(), 'utf8')) as Record<string, unknown>;
}

beforeAll(async () => {
	// The global setup rebuilds the CLI; the workspace packages it runs on are
	// only built by `pnpm build`.
	const stale = [CLI_PACKAGE_DIR, ...WORKSPACE_DEPENDENCIES].flatMap((dir) =>
		staleOutputs(dir).map((file) => relative(join(CLI_PACKAGE_DIR, '..'), join(dir, 'src', file)))
	);
	if (stale.length > 0) {
		throw new Error(
			`The CLI e2e tests run built code, but dist is missing or older than these sources:\n  ${stale
				.slice(0, 10)
				.join('\n  ')}\nRun "pnpm build", then run the tests again.`
		);
	}
	const handler = createMcpHandler({
		name: 'cli-e2e',
		version: '1.0.0',
		commands,
		host: '127.0.0.1',
		port: 0,
		toolStrategy: 'individual',
	});
	dispose = handler.dispose;
	server = createServer((req, res) => {
		if (requiredAuth !== null && req.headers.authorization !== requiredAuth) {
			res.writeHead(401).end();
			return;
		}
		if (req.method === 'POST' && req.url === '/stream/health-truncated') {
			req.resume();
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.end();
			return;
		}
		void handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	dispose();
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
	calls.ping = [];
	calls.pingKeys = [];
	calls.reset = 0;
	calls.unmarked = 0;
	requiredAuth = null;
	configHome = await mkdtemp(join(tmpdir(), 'afd-cli-e2e-'));
});

afterEach(async () => {
	await rm(configHome, { recursive: true, force: true });
});

describe('afd CLI against a real server', { timeout: 180_000 }, () => {
	describe('process lifetime over SSE', () => {
		it('connect, call, status, tools, batch and stream all exit on their own', async () => {
			const connect = await runCli(['connect', `${baseUrl}/sse`]);
			expectExit(connect, 0);
			expect(connect.stdout).toContain('Connected');

			const call = await runCli(['call', 'health-ping', 'echo=sse']);
			expectExit(call, 0);
			expect(call.stdout).toContain('✓ Success');
			expect(calls.ping).toEqual([{ echo: 'sse' }]);

			const status = await runCli(['status']);
			expectExit(status, 0);
			expect(status.stdout).toContain('Connected');

			const tools = await runCli(['tools', '--category', 'health']);
			expectExit(tools, 0);
			expect(tools.stdout).toContain('health-ping');
			expect(tools.stdout).not.toContain('db-reset');

			const batch = await runCli(['batch', '[{"command":"health-ping"}]']);
			expectExit(batch, 0);
			expect(batch.stdout).toContain('Batch completed successfully');

			const stream = await runCli(['stream', 'health-ping']);
			expectExit(stream, 0);
			expect(stream.stdout).toContain('Stream complete');
		});

		it('call --connect with an SSE URL exits without saved config', async () => {
			const call = await runCli([
				'call',
				'health-ping',
				'--connect',
				`${baseUrl}/sse`,
				'--transport',
				'sse',
			]);
			expectExit(call, 0);
			expect(call.stdout).toContain('✓ Success');
		});

		it('the interactive shell finishes queued input before disconnecting', async () => {
			const shell = await runCli(['shell', '--url', `${baseUrl}/sse`], 'call health-ping\n');
			expectExit(shell, 0);
			expect(shell.stdout).toContain('✓ Success');
			expect(shell.stdout).toContain('Goodbye!');
			expect(calls.ping).toHaveLength(1);
		});
	});

	describe('process lifetime over HTTP', () => {
		it('connect and call exit on their own', async () => {
			expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);

			const call = await runCli(['call', 'health-ping']);
			expectExit(call, 0);
			expect(call.stdout).toContain('✓ Success');
		});

		it('call --connect defaults to HTTP and exits', async () => {
			const call = await runCli(['call', 'health-ping', '--connect', `${baseUrl}/message`]);
			expectExit(call, 0);
			expect(call.stdout).toContain('✓ Success');
		});
	});

	describe('validate', () => {
		beforeEach(async () => {
			expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);
		});

		it('checks the tool listing without executing anything by default', async () => {
			const run = await runCli(['validate']);
			expect(calls.reset, 'validate ran the mutation command').toBe(0);
			expect(calls.ping).toEqual([]);
			expectExit(run, 0);
			expect(run.stdout).toContain('db-reset');
			expect(run.stdout).toContain('--execute');
		});

		it('--execute runs read-only tools with example input and skips mutations and unmarked tools', async () => {
			const run = await runCli(['validate', '--execute', '--verbose']);
			expect(calls.reset, 'validate --execute ran the mutation command').toBe(0);
			expect(calls.unmarked, 'validate --execute ran an unmarked command').toBe(0);
			expect(calls.ping).toEqual([{ echo: 'hello' }]);
			// health-score returns confidence 1.5, which is a real validation failure.
			expectExit(run, 1);
			expect(run.stdout).toMatch(/db-reset.*skipped.*mutation/i);
			expect(run.stdout).toMatch(/db-unmarked.*skipped.*not marked read-only/i);
			expect(run.stdout).toContain('confidence must be between 0 and 1');
		});

		it('--execute --category filters on _meta.category', async () => {
			const run = await runCli(['validate', '--execute', '--category', 'db']);
			expect(calls.reset, 'validate --execute ran the mutation command').toBe(0);
			expect(calls.unmarked, 'validate --execute ran an unmarked command').toBe(0);
			expect(calls.ping).toEqual([]);
			expectExit(run, 0);
			expect(run.stdout).toMatch(/db-reset.*skipped/i);
			expect(run.stdout).toMatch(/db-unmarked.*skipped.*not marked read-only/i);
			expect(run.stdout).not.toContain('health-ping');
		});
	});

	describe('out-of-range confidence', () => {
		it('call, batch and stream render confidence 1.5 without crashing', async () => {
			expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);

			const call = await runCli(['call', 'health-score']);
			expectExit(call, 0);
			expect(call.stdout).toContain('Confidence:');
			expect(call.stderr).not.toContain('RangeError');

			const batch = await runCli(['batch', '[{"command":"health-score"}]']);
			expectExit(batch, 0);
			expect(batch.stdout).toContain('Confidence:');

			const stream = await runCli(['stream', 'health-score']);
			expectExit(stream, 0);
			expect(stream.stdout).toContain('Confidence:');
		});
	});

	describe('stream failures', () => {
		beforeEach(async () => {
			expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);
		});

		it.each(['json', 'text'] as const)(
			'exits nonzero for error, timeout, and truncated streams with %s output',
			async (format) => {
				const formatArgs = ['--format', format];
				const failed = await runCli(['stream', 'evil-fail', ...formatArgs]);
				expectExit(failed, 1);
				if (format === 'json') expectJsonStreamFailure(failed, 'EVIL');
				else expect(failed.stdout).toContain('Stream error');

				const timedOut = await runCli(['stream', 'health-slow', '--timeout', '25', ...formatArgs]);
				expectExit(timedOut, 1);
				if (format === 'json') expectJsonStreamFailure(timedOut, 'STREAM_TIMEOUT');
				else expect(timedOut.stdout).toContain('STREAM_TIMEOUT');

				const truncated = await runCli(['stream', 'health-truncated', ...formatArgs]);
				expectExit(truncated, 1);
				if (format === 'json') expectJsonStreamFailure(truncated, 'STREAM_TRUNCATED');
				else expect(truncated.stdout).toContain('STREAM_TRUNCATED');
			}
		);
	});
	describe('terminal escape injection', () => {
		beforeEach(async () => {
			expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);
		});

		it('call, tools, batch and validate strip escape sequences from server text', async () => {
			const call = await runCli(['call', 'evil-echo', '--verbose']);
			expectExit(call, 0);
			expectTerminalSafe(call, 'string-data', 'reasoning', 'warning');

			const failed = await runCli(['call', 'evil-fail']);
			expectExit(failed, 1);
			expectTerminalSafe(failed, '[EVIL] message', 'advice');

			const tools = await runCli(['tools', '--category', 'evil']);
			expectExit(tools, 0);
			expectTerminalSafe(tools, 'evil/', 'Echo text back');

			const batch = await runCli([
				'batch',
				'[{"command":"evil-echo"},{"command":"evil-fail"}]',
				'--verbose',
			]);
			expectExit(batch, 1);
			expectTerminalSafe(batch, 'string-data', '[EVIL] message', 'advice');

			const validate = await runCli(['validate', '--execute', '--verbose', '--category', 'evil']);
			expectTerminalSafe(validate, 'evil-echo', 'evil-fail');
		});

		it('stream and shell strip escape sequences from server text', async () => {
			const stream = await runCli(['stream', 'evil-echo']);
			expectExit(stream, 0);
			expectTerminalSafe(stream, 'string-data', 'reasoning');

			const streamError = await runCli(['stream', 'evil-fail']);
			expectExit(streamError, 1);
			expectTerminalSafe(streamError, 'message', 'advice');

			const shell = await runCli(['shell'], 'evil-echo\nevil-fail\ntools evil\n');
			expectExit(shell, 0);
			expectTerminalSafe(shell, 'string-data', '[EVIL] message', 'Echo text back');
		});

		it('JSON output for call, batch and stream escapes DEL and C1 while keeping data intact', async () => {
			const expectEscaped = (raw: string) => {
				for (const escaped of ['\\u007f', '\\u009b', '\\u009c', '\\u009d']) {
					expect(raw).toContain(escaped);
				}
			};

			const call = await runCli(['call', 'evil-echo', '--format', 'json']);
			expectExit(call, 0);
			expectTerminalSafe(call, 'string-data', 'reasoning', 'warning');
			expectEscaped(call.stdout);
			expect(JSON.parse(call.stdout).data).toBe(hostile('string-data'));

			const batch = await runCli([
				'batch',
				'[{"command":"evil-echo"},{"command":"evil-fail"}]',
				'--format',
				'json',
			]);
			expectExit(batch, 1);
			expectTerminalSafe(batch, 'string-data', 'message', 'advice');
			expectEscaped(batch.stdout);
			const parsedBatch = JSON.parse(batch.stdout) as {
				results: Array<{
					result: { data?: string; error?: { message?: string; suggestion?: string } };
				}>;
			};
			expect(parsedBatch.results[0]?.result.data).toBe(hostile('string-data'));
			expect(parsedBatch.results[1]?.result.error?.message).toBe(hostile('message'));
			expect(parsedBatch.results[1]?.result.error?.suggestion).toBe(hostile('advice'));

			const stream = await runCli(['stream', 'evil-echo', '--format', 'json']);
			expectExit(stream, 0);
			expectTerminalSafe(stream, 'string-data', 'reasoning');
			expectEscaped(stream.stdout);
			const streamChunks = stream.stdout
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line) as { type: string; data?: unknown; reasoning?: string });
			expect(streamChunks.some((chunk) => chunk.data === hostile('string-data'))).toBe(true);
			expect(streamChunks.some((chunk) => chunk.reasoning === hostile('reasoning'))).toBe(true);

			const streamError = await runCli(['stream', 'evil-fail', '--format', 'json']);
			expectExit(streamError, 1);
			expectTerminalSafe(streamError, 'message', 'advice');
			expectEscaped(streamError.stdout);
			const errorChunks = streamError.stdout
				.trim()
				.split('\n')
				.map(
					(line) =>
						JSON.parse(line) as { type: string; error?: { message?: string; suggestion?: string } }
				);
			expect(errorChunks.at(-1)).toMatchObject({
				type: 'error',
				error: {
					message: hostile('message'),
					suggestion: hostile('advice'),
				},
			});
		});
	});

	describe('credentials', () => {
		it('sends --header and AFD_HEADERS on every request and never saves them', async () => {
			requiredAuth = 'Bearer e2e-secret';
			const header = 'Authorization: Bearer e2e-secret';

			const refused = await runCli(['connect', `${baseUrl}/sse`]);
			expectExit(refused, 3);

			const connect = await runCli(['connect', `${baseUrl}/sse`, '--header', header]);
			expectExit(connect, 0);
			expect(connect.stdout).toContain('Request headers are not saved');
			expect(await readFile(configFile(), 'utf8')).not.toContain('e2e-secret');

			// The saved connection alone is refused, with a hint on how to authenticate.
			const bare = await runCli(['call', 'health-ping']);
			expectExit(bare, 3);
			expect(bare.stderr).toContain(`Could not connect to ${baseUrl}/sse`);
			expect(bare.stderr).toContain('AFD_HEADERS');

			const fromEnv = await runCli(['call', 'health-ping', 'echo=env'], '', {
				AFD_HEADERS: header,
			});
			expectExit(fromEnv, 0);

			const overHttp = await runCli([
				'call',
				'health-ping',
				'echo=flag',
				'-H',
				header,
				'--connect',
				`${baseUrl}/message`,
			]);
			expectExit(overHttp, 0);

			const stream = await runCli(['stream', 'health-ping', '--header', header]);
			expectExit(stream, 0);
			expect(stream.stdout).toContain('Stream complete');

			const shell = await runCli(['shell', '-H', header], 'health-ping echo=shell\n');
			expectExit(shell, 0);

			expect(calls.ping).toEqual([{ echo: 'env' }, { echo: 'flag' }, {}, { echo: 'shell' }]);
		});

		it('rejects a malformed header before connecting', async () => {
			const run = await runCli(['call', 'health-ping', '--connect', baseUrl, '-H', 'nonsense']);
			expectExit(run, 2);
			expect(run.stderr).toContain('Use "Name: value"');

			const fromEnv = await runCli(['call', 'health-ping', '--connect', baseUrl], '', {
				AFD_HEADERS: 'nonsense',
			});
			expectExit(fromEnv, 2);
			expect(fromEnv.stderr).toContain('AFD_HEADERS line 1: Invalid header');

			// Neither Commander nor the parser repeats a mistyped header, which may be a credential.
			const leaky = await runCli([
				'call',
				'health-ping',
				'--connect',
				baseUrl,
				'-H',
				'Authorization Bearer sk-e2e-SECRET',
			]);
			expectExit(leaky, 2);
			expect(leaky.stderr).toContain('--header 1: Invalid header');
			expect(`${leaky.stdout}${leaky.stderr}`).not.toContain('SECRET');

			// connect resolves headers itself, outside requireClient.
			const connecting = await runCli([
				'connect',
				baseUrl,
				'-H',
				'Authorization Bearer sk-e2e-SECRET',
			]);
			expectExit(connecting, 2);
			expect(connecting.stderr).toContain('--header 1: Invalid header');
			expect(`${connecting.stdout}${connecting.stderr}`).not.toContain('SECRET');
			expect(calls.ping).toEqual([]);
		});

		it('redacts URL credentials in connect and status output', async () => {
			const url = `${baseUrl}/sse?token=e2e-token&page=1`;
			const connect = await runCli(['connect', url]);
			expectExit(connect, 0);
			expect(connect.stdout).toContain(`${baseUrl}/sse?token=***&page=1`);
			expect(connect.stdout).toContain('The URL contains credentials');

			const status = await runCli(['status']);
			expectExit(status, 0);
			expect(status.stdout).toContain('token=***');
			expect(connect.stdout + connect.stderr + status.stdout + status.stderr).not.toContain(
				'e2e-token'
			);
		});

		it.skipIf(process.platform === 'win32')('saves the config file with mode 0600', async () => {
			expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);
			expect((await stat(configFile())).mode & 0o777).toBe(0o600);
		});
	});

	describe('saved connection', () => {
		it('the shell saves the transport together with the URL', async () => {
			expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);
			expect(await savedConfig()).toMatchObject({
				serverUrl: `${baseUrl}/message`,
				transport: 'http',
			});

			expectExit(await runCli(['shell', '--url', `${baseUrl}/sse`], 'exit\n'), 0);
			expect(await savedConfig()).toMatchObject({ serverUrl: `${baseUrl}/sse`, transport: 'sse' });

			const call = await runCli(['call', 'health-ping']);
			expectExit(call, 0);
		});
	});

	describe('interactive shell input', () => {
		it('keeps whitespace in JSON arguments, resolves kebab-case names and stops at exit', async () => {
			const input = [
				'health-ping {"echo": "two  spaces\\tand a tab"}',
				'call health-ping echo="quoted value"',
				'exit',
				'health-ping {"echo": "after exit"}',
			].join('\n');
			const shell = await runCli(['shell', '--url', `${baseUrl}/message`], `${input}\n`);
			expectExit(shell, 0);
			expect(calls.ping).toEqual([{ echo: 'two  spaces\tand a tab' }, { echo: 'quoted value' }]);
			expect(shell.stdout).toContain('Goodbye!');
		});
	});

	describe('scenario run', () => {
		let scenarioDir: string;

		beforeEach(async () => {
			scenarioDir = await mkdtemp(join(tmpdir(), 'afd-cli-scenarios-'));
			// Both scenarios fail and both call health-ping, at different step
			// positions. The first passes one step, so its outcome is `partial`.
			await writeFile(
				join(scenarioDir, 'a.scenario.yaml'),
				[
					'name: First',
					'description: Fails at its second step',
					'job: first-job',
					'steps:',
					'  - command: health-score',
					'    expect:',
					'      success: true',
					'  - command: health-ping',
					'    expect:',
					'      success: false',
				].join('\n')
			);
			await writeFile(
				join(scenarioDir, 'b.scenario.yaml'),
				[
					'name: Second',
					'description: Fails at its only step',
					'job: second-job',
					'steps:',
					'  - command: health-ping',
					'    expect:',
					'      success: false',
				].join('\n')
			);
		});

		afterEach(async () => {
			await rm(scenarioDir, { recursive: true, force: true });
		});

		const runScenarios = (...flags: string[]) =>
			runCli([
				'scenario',
				'run',
				scenarioDir,
				'--server',
				`${baseUrl}/message`,
				'--transport',
				'http',
				'--no-color',
				...flags,
			]);

		it('stops after the first failing (here partial) scenario by default', async () => {
			const run = await runScenarios();
			expectExit(run, 1);
			expect(run.stdout).toContain('▸ first-job');
			expect(run.stdout).not.toContain('▸ second-job');
		});

		it("sends a step's meta as the call's _meta", async () => {
			await rm(join(scenarioDir, 'b.scenario.yaml'));
			await writeFile(
				join(scenarioDir, 'a.scenario.yaml'),
				[
					'name: Keyed',
					'description: Sends an idempotency key on one step',
					'job: keyed-job',
					'steps:',
					'  - command: health-ping',
					'    meta: { dev.afd/idempotencyKey: scenario-k1 }',
					'    expect:',
					'      success: true',
					'  - command: health-ping',
					'    expect:',
					'      success: true',
				].join('\n')
			);
			const run = await runScenarios();
			expectExit(run, 0);
			expect(calls.pingKeys).toEqual(['scenario-k1', undefined]);
		});

		it('--no-stop-on-failure runs every scenario and numbers steps per scenario', async () => {
			const run = await runScenarios('--no-stop-on-failure');
			expectExit(run, 1);
			expect(run.stdout).toContain('▸ first-job');
			expect(run.stdout).toContain('▸ second-job');
			expect(run.stdout).toMatch(/\[1\/2\] health-score/);
			expect(run.stdout).toMatch(/\[2\/2\] health-ping/);
			expect(run.stdout).toMatch(/\[1\/1\] health-ping/);
			expect(run.stdout).not.toContain('[0/');
		});
	});
});

describe('exit codes and JSON output for agents (#1751)', { timeout: 60_000 }, () => {
	/** An agent opts in to the contract with AFD_FORMAT=json (stdout is piped here). */
	const piped = { AFD_FORMAT: 'json' };

	/** The one JSON document on stdout, and nothing on stderr's JSON side. */
	function json(run: CliRun): { success: boolean; error?: { code: string; suggestion?: string } } {
		return JSON.parse(run.stdout) as {
			success: boolean;
			error?: { code: string; suggestion?: string };
		};
	}

	it('exits 0 with a JSON CommandResult under AFD_FORMAT=json', async () => {
		const run = await runCli(['call', 'health-ping', '--connect', `${baseUrl}/mcp`], '', piped);
		expectExit(run, 0);
		expect(json(run)).toMatchObject({ success: true, data: { pong: true } });
		// -f text still prints text.
		const text = await runCli(
			['call', 'health-ping', '--connect', `${baseUrl}/mcp`, '-f', 'text'],
			'',
			piped
		);
		expectExit(text, 0);
		expect(text.stdout).toContain('Success');
	});

	it('exits 1 for a command failure, and for a batch with a failed command', async () => {
		const failed = await runCli(['call', 'evil-fail', '--connect', `${baseUrl}/mcp`], '', piped);
		expectExit(failed, 1);
		expect(json(failed)).toMatchObject({ success: false, error: { code: 'EVIL' } });

		expectExit(await runCli(['connect', `${baseUrl}/mcp`]), 0);
		const batch = await runCli(
			['batch', '[{"command":"health-ping"},{"command":"evil-fail"}]'],
			'',
			piped
		);
		expectExit(batch, 1);
		expect(JSON.parse(batch.stdout)).toMatchObject({ summary: { failureCount: 1 } });
	});

	it.each([
		['an unknown option', ['call', 'health-ping', '--connect', 'URL', '--no-such-option']],
		['a missing argument', ['call', '--connect', 'URL']],
		['a format outside the choices', ['tools', '-f', 'yaml']],
		['malformed arguments', ['call', 'health-ping', 'echo', '--connect', 'URL']],
		['a malformed header', ['call', 'health-ping', '--connect', 'URL', '-H', 'nonsense']],
		['--approve without --module', ['call', 'db-reset', '--connect', 'URL', '--approve']],
		['an invalid batch', ['batch', 'not json']],
	])('exits 2 with INVALID_COMMAND_ARGS for %s', async (_label, args) => {
		const run = await runCli(
			args.map((arg) => (arg === 'URL' ? `${baseUrl}/mcp` : arg)),
			'',
			piped
		);
		expectExit(run, 2);
		expect(json(run)).toMatchObject({
			success: false,
			error: { code: 'INVALID_COMMAND_ARGS', suggestion: expect.any(String) },
		});
		expect(calls.ping).toEqual([]);
		expect(calls.reset).toBe(0);
	});

	it.each([
		['call', ['call', 'health-ping']],
		['stream', ['stream', 'health-ping']],
		['metadata', ['call', 'health-ping', '--meta']],
		['unknown option', ['call', 'health-ping']],
	])(
		'%s finishes one JSON usage error for a slow pipe reader before connecting',
		async (kind, args) => {
			expectExit(await runCli(['connect', `${baseUrl}/mcp`]), 0);
			// JSON escaping fills even a large pipe buffer within the OS argument limit.
			const token = '\x01'.repeat(process.platform === 'win32' ? 25_000 : 100_000);
			let connected = false;
			const onConnection = () => {
				connected = true;
			};
			server.on('connection', onConnection);
			try {
				const arg = kind === 'unknown option' ? `--${token}` : token;
				const run = await runCli([...args, arg], '', piped, true);
				expectExit(run, 2);
				expect(connected).toBe(false);
				expect(json(run)).toMatchObject({
					success: false,
					error: { code: 'INVALID_COMMAND_ARGS', message: expect.stringContaining(token) },
				});
			} finally {
				server.off('connection', onConnection);
			}
		}
	);

	it('prints a usage error as text with -f text', async () => {
		const run = await runCli(['call', 'health-ping', '--no-such-option', '-f', 'text'], '', piped);
		expectExit(run, 2);
		expect(run.stdout).toBe('');
		expect(run.stderr).toContain("unknown option '--no-such-option'");
	});

	it('exits 3 with NOT_CONNECTED or CONNECTION_ERROR', async () => {
		const none = await runCli(['call', 'health-ping'], '', piped);
		expectExit(none, 3);
		expect(json(none)).toMatchObject({ success: false, error: { code: 'NOT_CONNECTED' } });

		// A port that nothing listens on: the server above closes it again.
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
		const port = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		const down = await runCli(
			['call', 'health-ping', '--connect', `http://127.0.0.1:${port}/mcp`],
			'',
			piped
		);
		expectExit(down, 3);
		expect(json(down)).toMatchObject({
			success: false,
			error: { code: 'CONNECTION_ERROR', suggestion: expect.stringContaining('afd auth login') },
		});
	});

	it('exits 4 with OUTCOME_UNKNOWN when a write outlasts the timeout', async () => {
		const run = await runCli(
			['call', 'slow-write', '--connect', `${baseUrl}/mcp`, '--timeout', '500'],
			'',
			piped
		);
		expectExit(run, 4);
		expect(json(run)).toMatchObject({
			success: false,
			error: { code: 'OUTCOME_UNKNOWN', retryable: false },
		});
	});

	it('reports a lost read-only result as retryable, not OUTCOME_UNKNOWN', async () => {
		const run = await runCli(
			['call', 'slow-read', '--connect', `${baseUrl}/mcp`, '--timeout', '500'],
			'',
			piped
		);
		expectExit(run, 1);
		const result = json(run) as { success: boolean; error: Record<string, unknown> };
		expect(result.success).toBe(false);
		expect(result.error.code).not.toBe('OUTCOME_UNKNOWN');
		expect(result.error).toMatchObject({
			retryable: true,
			suggestion: expect.stringContaining('read-only'),
		});
	});

	it('exits 3 with UNAUTHORIZED as JSON when the server refuses the connection', async () => {
		requiredAuth = 'Bearer e2e-secret';
		const run = await runCli(['call', 'health-ping', '--connect', `${baseUrl}/mcp`], '', piped);
		expectExit(run, 3);
		expect(json(run)).toMatchObject({
			success: false,
			error: { code: 'UNAUTHORIZED', suggestion: expect.any(String) },
		});
		const connect = await runCli(['connect', `${baseUrl}/mcp`], '', piped);
		expectExit(connect, 3);
		expect(json(connect)).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });
		// No spinner frames beside the JSON failure.
		expect(connect.stderr).toBe('');
	});

	it('never prints credentials of a URL it could not connect to', async () => {
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
		const port = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		const url = `http://127.0.0.1:${port}/mcp?token=SECRET`;
		for (const args of [
			['call', 'health-ping', '--connect', url],
			['connect', url],
			['call', 'health-ping', '--connect', url, '-f', 'text'],
		]) {
			const run = await runCli(args, '', piped);
			expectExit(run, 3);
			expect(run.stdout + run.stderr).not.toContain('SECRET');
			expect(run.stdout + run.stderr).toContain(`http://127.0.0.1:${port}/mcp?token=***`);
		}
	});

	it('rejects embedded userinfo up front as INVALID_COMMAND_ARGS without sending a request or persisting config (#5275)', async () => {
		let receivedRequests = 0;
		const spyServer = createServer((_req, res) => {
			receivedRequests += 1;
			res.writeHead(200);
			res.end();
		});
		await new Promise<void>((resolve) => spyServer.listen(0, '127.0.0.1', resolve));
		const port = (spyServer.address() as AddressInfo).port;
		const badUrl = `http://alice:s3cret@127.0.0.1:${port}/mcp?token=qsecret`;
		const redacted = `http://***@127.0.0.1:${port}/mcp?token=***`;

		try {
			// Save a valid connection first so we prove the rejected connect leaves persisted config untouched.
			const normalUrl = `${baseUrl}/mcp`;
			expectExit(await runCli(['connect', normalUrl], '', piped), 0);
			const configBefore = await savedConfig();

			for (const args of [
				['connect', badUrl],
				['call', 'health-ping', '--connect', badUrl],
			]) {
				const run = await runCli(args, '', piped);
				expectExit(run, 2);
				expect(run.stderr).toBe('');
				expect(json(run)).toMatchObject({
					success: false,
					error: {
						code: 'INVALID_COMMAND_ARGS',
						retryable: false,
						message: expect.stringContaining(redacted),
						suggestion: expect.stringContaining('--header'),
					},
				});
				expect(run.stdout + run.stderr).not.toContain('alice');
				expect(run.stdout + run.stderr).not.toContain('s3cret');
				expect(run.stdout + run.stderr).not.toContain('qsecret');
			}

			const textRun = await runCli(['connect', badUrl, '-f', 'text'], '', piped);
			expectExit(textRun, 2);
			expect(textRun.stdout).toBe('');
			expect(textRun.stderr).toContain(redacted);
			expect(textRun.stderr).toContain('--header');
			expect(textRun.stderr).not.toContain('alice');
			expect(textRun.stderr).not.toContain('s3cret');
			expect(textRun.stderr).not.toContain('qsecret');

			expect(receivedRequests).toBe(0);
			expect(await savedConfig()).toEqual(configBefore);

			// Hand-edited config with userinfo is also reported as INVALID_COMMAND_ARGS by status with zero requests.
			await writeFile(
				configFile(),
				JSON.stringify({ serverUrl: badUrl, transport: 'streamable-http', timeout: 30000 })
			);
			const status = await runCli(['status'], '', piped);
			expectExit(status, 0);
			expect(status.stderr).toBe('');
			expect(json(status)).toMatchObject({
				success: true,
				data: {
					connected: false,
					url: redacted,
					transport: 'streamable-http',
					error: {
						code: 'INVALID_COMMAND_ARGS',
						retryable: false,
						message: expect.stringContaining(redacted),
						suggestion: expect.stringContaining('--header'),
					},
				},
			});
			expect(status.stdout).not.toContain('alice');
			expect(status.stdout).not.toContain('s3cret');
			expect(status.stdout).not.toContain('qsecret');

			const statusText = await runCli(['status', '-f', 'text'], '', piped);
			expectExit(statusText, 0);
			expect(statusText.stdout).toContain('Not connected');
			expect(statusText.stderr).toContain(redacted);
			expect(statusText.stderr).toContain('--header');
			expect(statusText.stderr).not.toContain('Could not connect');
			expect(statusText.stdout + statusText.stderr).not.toContain('alice');
			expect(statusText.stdout + statusText.stderr).not.toContain('s3cret');
			expect(statusText.stdout + statusText.stderr).not.toContain('qsecret');
			expect(receivedRequests).toBe(0);
		} finally {
			await new Promise<void>((resolve) => spyServer.close(() => resolve()));
		}
	});

	it.each([
		['--help', ['--help']],
		['--version', ['--version']],
		['a subcommand --help', ['auth', 'login', '--help']],
	])('exits 0 for %s', async (_label, args) => {
		expectExit(await runCli(args, '', piped), 0);
	});

	it.each([
		['a missing subcommand', ['auth']],
		['an unknown option on a nested subcommand', ['auth', 'login', '--no-such-option']],
		['an unknown command', ['no-such-command']],
	])('exits 2 with one JSON line and a quiet stderr for %s', async (_label, args) => {
		const run = await runCli(args, '', piped);
		expectExit(run, 2);
		expect(run.stdout.trim().split('\n')).toHaveLength(1);
		expect(json(run)).toMatchObject({
			success: false,
			error: { code: 'INVALID_COMMAND_ARGS', suggestion: expect.stringContaining('--help') },
		});
		expect(run.stderr).toBe('');
	});

	it.each([
		['an unknown command', ['nope'], /unknown command 'nope'/, 'afd --help'],
		['help for an unknown command', ['help', 'nope'], /unknown command 'nope'/, 'afd --help'],
		['a nested unknown option', ['auth', 'login', '--bogus'], /--bogus/, 'afd auth login --help'],
	])('names the right command for %s', async (_label, args, message, help) => {
		const run = await runCli(args, '', piped);
		expectExit(run, 2);
		const result = json(run) as unknown as { error: { message: string; suggestion: string } };
		expect(result.error.message).toMatch(message);
		expect(result.error.suggestion).toContain(`"${help}"`);
	});

	it('prints scenario failures in JSON with --json over AFD_FORMAT=text, and in text without it', async () => {
		const text = { AFD_FORMAT: 'text' };
		const args = ['scenario', 'validate', '.', '--require-coverage'];
		const asJson = await runCli([...args, '--json'], '', text);
		expectExit(asJson, 2);
		expect(json(asJson)).toMatchObject({ error: { code: 'INVALID_COMMAND_ARGS' } });
		const asText = await runCli(args, '', text);
		expectExit(asText, 2);
		expect(asText.stdout).toBe('');
		expect(asText.stderr).toContain('--require-coverage');
	});

	it('prints a text usage error once', async () => {
		const run = await runCli(['call', '--no-such-option', '-f', 'text'], '', piped);
		expectExit(run, 2);
		expect(run.stderr.match(/unknown option/g)).toHaveLength(1);
	});

	it('outputs JSON CommandResults for connect, status, validate and disconnect while piped (#4204)', async () => {
		const url = `${baseUrl}/mcp?token=e2e-secret-token&page=1`;
		const redacted = `${baseUrl}/mcp?token=***&page=1`;

		// connect: JSON success with redacted URL, transport, serverInfo and credentials warning.
		const connect = await runCli(['connect', url], '', piped);
		expectExit(connect, 0);
		expect(connect.stderr).toBe('');
		expect(connect.stdout).not.toContain('e2e-secret-token');
		expect(JSON.parse(connect.stdout)).toMatchObject({
			success: true,
			data: {
				connected: true,
				url: redacted,
				transport: 'streamable-http',
				serverInfo: { name: 'cli-e2e', version: '1.0.0' },
			},
			warnings: [expect.objectContaining({ code: 'URL_CONTAINS_CREDENTIALS' })],
		});

		// status while connected: JSON success with redacted URL, transport and serverInfo.
		const status = await runCli(['status'], '', piped);
		expectExit(status, 0);
		expect(status.stderr).toBe('');
		expect(status.stdout).not.toContain('e2e-secret-token');
		expect(JSON.parse(status.stdout)).toMatchObject({
			success: true,
			data: {
				connected: true,
				url: redacted,
				transport: 'streamable-http',
				serverInfo: { name: 'cli-e2e', version: '1.0.0' },
			},
		});

		// status when the saved server refuses auth: JSON CommandResult reporting disconnected + error.
		requiredAuth = 'Bearer other-secret';
		const statusUnauth = await runCli(['status'], '', piped);
		expectExit(statusUnauth, 0);
		expect(statusUnauth.stderr).toBe('');
		expect(statusUnauth.stdout).not.toContain('e2e-secret-token');
		expect(JSON.parse(statusUnauth.stdout)).toMatchObject({
			success: true,
			data: {
				connected: false,
				url: redacted,
				transport: 'streamable-http',
				error: {
					code: 'UNAUTHORIZED',
					suggestion: expect.stringContaining('afd auth login'),
					retryable: false,
				},
			},
		});
		requiredAuth = null;

		// validate (listing only): JSON success with report.
		const validate = await runCli(['validate'], '', piped);
		expectExit(validate, 0);
		expect(validate.stderr).toBe('');
		const validateJson = JSON.parse(validate.stdout) as {
			success: boolean;
			data: {
				mode: string;
				valid: boolean;
				executed: boolean;
				strict: boolean;
				summary: { total: number; failed: number; skipped: number };
				results: Array<{ name: string; valid: boolean }>;
			};
		};
		expect(validateJson).toMatchObject({
			success: true,
			data: {
				mode: 'commands',
				valid: true,
				executed: false,
				strict: false,
				summary: { failed: 0, skipped: 0 },
				results: expect.arrayContaining([
					expect.objectContaining({ name: 'health-ping', valid: true }),
				]),
			},
		});
		expect(validateJson.data.summary.total).toBeGreaterThanOrEqual(commands.length);

		// validate --execute --category db: JSON success with skipped count.
		const validateSkipped = await runCli(['validate', '--execute', '--category', 'db'], '', piped);
		expectExit(validateSkipped, 0);
		expect(validateSkipped.stderr).toBe('');
		expect(JSON.parse(validateSkipped.stdout)).toMatchObject({
			success: true,
			data: {
				mode: 'commands',
				valid: true,
				executed: true,
				category: 'db',
				summary: { total: 2, failed: 0, skipped: 2 },
			},
		});

		// validate --execute (health-score returns confidence 1.5): JSON failure carrying the report.
		const validateFail = await runCli(['validate', '--execute'], '', piped);
		expectExit(validateFail, 1);
		expect(validateFail.stderr).toBe('');
		expect(JSON.parse(validateFail.stdout)).toMatchObject({
			success: false,
			error: {
				code: 'VALIDATION_FAILED',
				suggestion: expect.any(String),
				details: {
					mode: 'commands',
					valid: false,
					executed: true,
					summary: { failed: 1 },
					results: expect.arrayContaining([
						expect.objectContaining({ name: 'health-score', valid: false }),
					]),
				},
			},
		});

		// validate --surface: JSON success carrying the surface report, and --strict JSON failure.
		const validateSurface = await runCli(['validate', '--surface'], '', piped);
		expectExit(validateSurface, 0);
		expect(validateSurface.stderr).toBe('');
		expect(JSON.parse(validateSurface.stdout)).toMatchObject({
			success: true,
			data: {
				mode: 'surface',
				valid: true,
				summary: { commandCount: expect.any(Number), errorCount: 0 },
			},
		});

		const validateSurfaceStrict = await runCli(['validate', '--surface', '--strict'], '', piped);
		expectExit(validateSurfaceStrict, 1);
		expect(validateSurfaceStrict.stderr).toBe('');
		expect(JSON.parse(validateSurfaceStrict.stdout)).toMatchObject({
			success: false,
			error: {
				code: 'VALIDATION_FAILED',
				suggestion: expect.any(String),
				details: {
					mode: 'surface',
					valid: false,
					strict: true,
					summary: { commandCount: expect.any(Number) },
				},
			},
		});

		// validate --surface --execute: usage error (exit 2) in JSON, and text with -f text.
		const conflictJson = await runCli(['validate', '--surface', '--execute'], '', piped);
		expectExit(conflictJson, 2);
		expect(conflictJson.stderr).toBe('');
		expect(json(conflictJson)).toMatchObject({
			success: false,
			error: { code: 'INVALID_COMMAND_ARGS' },
		});
		const conflictText = await runCli(
			['validate', '--surface', '--execute', '-f', 'text'],
			'',
			piped
		);
		expectExit(conflictText, 2);
		expect(conflictText.stdout).toBe('');
		expect(conflictText.stderr).toContain('--surface and --execute');

		// disconnect: JSON success with redacted previous URL.
		const disconnect = await runCli(['disconnect'], '', piped);
		expectExit(disconnect, 0);
		expect(disconnect.stderr).toBe('');
		expect(disconnect.stdout).not.toContain('e2e-secret-token');
		expect(JSON.parse(disconnect.stdout)).toMatchObject({
			success: true,
			data: { disconnected: true, url: redacted },
		});

		// status and disconnect when nothing is saved.
		const statusNone = await runCli(['status'], '', piped);
		expectExit(statusNone, 0);
		expect(statusNone.stderr).toBe('');
		expect(JSON.parse(statusNone.stdout)).toMatchObject({
			success: true,
			data: { connected: false },
		});
		const disconnectNone = await runCli(['disconnect'], '', piped);
		expectExit(disconnectNone, 0);
		expect(disconnectNone.stderr).toBe('');
		expect(JSON.parse(disconnectNone.stdout)).toMatchObject({
			success: true,
			data: { disconnected: false },
		});

		// status when the saved server cannot be reached at all: still exit 0 and
		// success: true (as in text mode), reporting it in data.error with a suggestion.
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
		const unreachable = `http://127.0.0.1:${(closed.address() as AddressInfo).port}/mcp`;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		await writeFile(configFile(), JSON.stringify({ serverUrl: unreachable }));
		const statusDown = await runCli(['status'], '', piped);
		expectExit(statusDown, 0);
		expect(statusDown.stderr).toBe('');
		expect(JSON.parse(statusDown.stdout)).toEqual({
			success: true,
			data: {
				connected: false,
				url: unreachable,
				transport: 'streamable-http',
				error: {
					code: 'CONNECTION_ERROR',
					message: expect.stringContaining(`Could not connect to ${unreachable}`),
					suggestion: `Check that the server is running at ${unreachable}; if the transport is wrong, run "afd connect <url> --transport <type>" again`,
					retryable: true,
				},
			},
		});

		// -f text overrides AFD_FORMAT=json, and -f json works without AFD_FORMAT.
		const connectText = await runCli(['connect', `${baseUrl}/mcp`, '-f', 'text'], '', piped);
		expectExit(connectText, 0);
		expect(connectText.stdout).toContain('Connected');

		const statusJsonExplicit = await runCli(['status', '-f', 'json'], '', { AFD_FORMAT: '' });
		expectExit(statusJsonExplicit, 0);
		expect(statusJsonExplicit.stderr).toBe('');
		expect(JSON.parse(statusJsonExplicit.stdout)).toMatchObject({
			success: true,
			data: { connected: true, url: `${baseUrl}/mcp`, transport: 'streamable-http' },
		});
	});
});

describe('without AFD_FORMAT, the earlier output and exit codes (#1751, until #4265)', {
	timeout: 60_000,
}, () => {
	const legacy = { AFD_FORMAT: '' };

	it('prints text to a pipe and exits 1 for a usage error, no connection and an unknown outcome', async () => {
		const ok = await runCli(['call', 'health-ping', '--connect', `${baseUrl}/mcp`], '', legacy);
		expectExit(ok, 0);
		expect(ok.stdout).toContain('Success');

		const usage = await runCli(
			['call', 'health-ping', '--connect', `${baseUrl}/mcp`, '--no-such-option'],
			'',
			legacy
		);
		expectExit(usage, 1);
		expect(usage.stdout).toBe('');
		expect(usage.stderr).toContain("unknown option '--no-such-option'");

		expectExit(await runCli(['call', 'health-ping'], '', legacy), 1);
		expectExit(await runCli(['auth'], '', legacy), 1);
		expectExit(
			await runCli(
				['call', 'slow-write', '--connect', `${baseUrl}/mcp`, '--timeout', '500'],
				'',
				legacy
			),
			1
		);
	});

	it('exits 1 for a refused --meta or --context, as text or as JSON with -f json', async () => {
		const url = `${baseUrl}/mcp`;
		const malformed = await runCli(
			['call', 'health-ping', '--connect', url, '--meta', 'novalue'],
			'',
			legacy
		);
		expectExit(malformed, 1);
		expect(malformed.stderr).toContain('--meta expects key=value');
		expect(malformed.stderr).toContain('Suggestion:');

		const withModule = await runCli(
			['call', 'health-ping', '--module', './no-such-module.mjs', '--context', 'reading'],
			'',
			legacy
		);
		expectExit(withModule, 1);
		expect(withModule.stderr).toContain('--meta and --context are sent as MCP _meta');

		const streamed = await runCli(['stream', 'health-ping', '--meta', 'novalue'], '', legacy);
		expectExit(streamed, 1);
		expect(streamed.stderr).toContain('--meta expects key=value');

		const asJson = await runCli(
			['call', 'health-ping', '--connect', url, '--meta', 'novalue', '-f', 'json'],
			'',
			legacy
		);
		expectExit(asJson, 1);
		expect(JSON.parse(asJson.stdout)).toMatchObject({
			success: false,
			error: { code: 'INVALID_COMMAND_ARGS', suggestion: expect.stringContaining('key=value') },
		});
	});

	it('exits 2 for a batch with a failed command, and 1 for a batch that failed', async () => {
		expectExit(await runCli(['connect', `${baseUrl}/mcp`]), 0);
		const partial = await runCli(
			['batch', '[{"command":"health-ping"},{"command":"evil-fail"}]'],
			'',
			legacy
		);
		expectExit(partial, 2);
		expectExit(await runCli(['batch', 'not json'], '', legacy), 1);
	});

	it('exits 1 for every other refusal and failure without AFD_FORMAT', async () => {
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
		const port = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		const refused = await runCli(['connect', `http://127.0.0.1:${port}/mcp`], '', legacy);
		expectExit(refused, 1);
		expect(refused.stderr).toContain('Could not connect');

		expectExit(await runCli(['validate', '--surface', '--execute'], '', legacy), 1);
		expectExit(await runCli(['scenario', 'validate', '.', '--require-coverage'], '', legacy), 1);
		expectExit(await runCli(['auth', 'login', `${baseUrl}/mcp`, '--timeout', '-1'], '', legacy), 1);
		expectExit(
			await runCli(['replay', 'x.jsonl', '--module', 'm.js', '--max-entries', '0'], '', legacy),
			1
		);

		expectExit(await runCli(['connect', `${baseUrl}/message`, '--transport', 'http']), 0);
		expectExit(await runCli(['stream', 'evil-fail'], '', legacy), 1);
	});

	it('reads any -f value but json as text, as before', async () => {
		const run = await runCli(
			['call', 'health-ping', '--connect', `${baseUrl}/mcp`, '-f', 'table'],
			'',
			legacy
		);
		expectExit(run, 0);
		expect(run.stdout).toContain('Success');
		// With AFD_FORMAT set the value is refused as a usage error.
		const strict = await runCli(
			['call', 'health-ping', '--connect', `${baseUrl}/mcp`, '-f', 'table'],
			'',
			{ AFD_FORMAT: 'json' }
		);
		expectExit(strict, 2);
	});

	it('still prints a failure as JSON when -f json asks for it', async () => {
		const run = await runCli(['call', 'health-ping', '-f', 'json'], '', legacy);
		expectExit(run, 1);
		expect(JSON.parse(run.stdout)).toMatchObject({
			success: false,
			error: { code: 'NOT_CONNECTED' },
		});
	});
});

/**
 * `--meta`, `--context` and `stream --confirm` (#1749) against a server with a declared context, a
 * required context field and a command that asks for confirmation.
 */
describe('afd CLI request _meta against a real server', { timeout: 180_000 }, () => {
	const tenants: unknown[] = [];
	let metaServer: Server;
	let metaDispose: () => void;
	let metaUrl: string;

	beforeAll(async () => {
		const handler = createMcpHandler({
			name: 'cli-meta-e2e',
			version: '1.0.0',
			host: '127.0.0.1',
			port: 0,
			toolStrategy: 'individual',
			confirmations: 'enforce',
			contexts: [
				{ name: 'reading', description: 'Read notes' },
				{ name: 'writing', description: 'Change notes' },
			],
			contextFields: [
				{ name: 'tenant', meta: 'dev.example/tenant', schema: z.string(), required: true },
			],
			commands: [
				defineCommand({
					name: 'note-read',
					description: 'Read the notes of the tenant',
					mutation: false,
					contexts: ['reading', 'writing'],
					input: z.object({}),
					expose: { mcp: true },
					async handler(_input, context) {
						const tenant = (context as { tenant?: unknown }).tenant;
						tenants.push(tenant);
						return success({ tenant });
					},
				}),
				defineCommand({
					name: 'note-write',
					description: 'Write a note',
					mutation: true,
					contexts: ['writing'],
					input: z.object({}),
					expose: { mcp: true },
					async handler() {
						return success({ written: true });
					},
				}),
				defineCommand({
					name: 'note-purge',
					description: 'Delete every note',
					mutation: true,
					destructive: true,
					confirmPrompt: 'Delete every note?',
					contexts: ['writing'],
					input: z.object({}),
					expose: { mcp: true },
					async handler() {
						return success({ purged: true });
					},
				}),
			],
		});
		metaDispose = handler.dispose;
		metaServer = createServer((req, res) => void handler(req, res));
		await new Promise<void>((resolve) => metaServer.listen(0, '127.0.0.1', resolve));
		metaUrl = `http://127.0.0.1:${(metaServer.address() as AddressInfo).port}/mcp`;
	});

	afterAll(async () => {
		metaDispose();
		metaServer.closeAllConnections();
		await new Promise<void>((resolve) => metaServer.close(() => resolve()));
	});

	beforeEach(() => {
		tenants.length = 0;
	});

	const tenant = ['--meta', 'dev.example/tenant=acme'];
	const json = (run: CliRun) => JSON.parse(run.stdout) as Record<string, unknown>;
	const chunks = (run: CliRun) =>
		run.stdout
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	const lastChunk = (run: CliRun) => chunks(run).at(-1);

	it('call --meta sends a declared context field as _meta', async () => {
		const run = await runCli(['call', 'note-read', '--connect', metaUrl, ...tenant, '-f', 'json']);
		expectExit(run, 0);
		expect(json(run)).toMatchObject({ success: true, data: { tenant: 'acme' } });
		expect(tenants).toEqual(['acme']);
	});

	it('call without the required field fails before the handler runs', async () => {
		const run = await runCli(['call', 'note-read', '--connect', metaUrl, '-f', 'json']);
		expectExit(run, 1);
		expect(json(run)).toMatchObject({ success: false });
		expect(tenants).toEqual([]);
	});

	it('call --context runs in that context and refuses commands outside it', async () => {
		const allowed = await runCli([
			'call',
			'note-read',
			'--connect',
			metaUrl,
			'--context',
			'reading',
			...tenant,
			'-f',
			'json',
		]);
		expectExit(allowed, 0);

		const refused = await runCli([
			'call',
			'note-write',
			'--connect',
			metaUrl,
			'--context',
			'reading',
			...tenant,
			'-f',
			'json',
		]);
		expectExit(refused, 1);
		expect(json(refused)).toMatchObject({
			success: false,
			error: { code: 'COMMAND_NOT_IN_CONTEXT' },
		});

		const written = await runCli([
			'call',
			'note-write',
			'--connect',
			metaUrl,
			'--context',
			'writing',
			...tenant,
			'-f',
			'json',
		]);
		expectExit(written, 0);
	});

	it('refuses --meta and --context with --module, which has no server to send them to', async () => {
		const run = await runCli([
			'call',
			'note-read',
			'--module',
			'./no-such-module.mjs',
			'--context',
			'reading',
		]);
		expectExit(run, 2);
		expect(run.stderr).toContain('--meta and --context are sent as MCP _meta');
	});

	it('rejects malformed or conflicting flags before connecting', async () => {
		const malformed = await runCli([
			'call',
			'note-read',
			'--connect',
			metaUrl,
			'--meta',
			'novalue',
		]);
		expectExit(malformed, 2);
		expect(malformed.stderr).toContain('--meta expects key=value');

		const conflicting = await runCli([
			'call',
			'note-read',
			'--connect',
			metaUrl,
			'--context',
			'reading',
			'--meta',
			'dev.afd/context=writing',
		]);
		expectExit(conflicting, 2);
		expect(conflicting.stderr).toContain('disagree');

		const conflictingStream = await runCli([
			'stream',
			'note-read',
			'--context',
			'reading',
			'--meta',
			'dev.afd/context=writing',
		]);
		expectExit(conflictingStream, 2);
		expect(conflictingStream.stderr).toContain('disagree');

		const conflictingStreamJson = await runCli([
			'stream',
			'note-read',
			'--context',
			'reading',
			'--meta',
			'dev.afd/context=writing',
			'-f',
			'json',
		]);
		expectExit(conflictingStreamJson, 2);
		expect(JSON.parse(conflictingStreamJson.stdout)).toMatchObject({
			error: {
				code: 'INVALID_COMMAND_ARGS',
				suggestion: expect.stringContaining('make it match --context'),
			},
		});
		expect(tenants).toEqual([]);
	});

	it('refuses a malformed stream --meta as a usage error before connecting', async () => {
		const run = await runCli(['stream', 'note-read', '--meta', 'novalue']);
		expectExit(run, 2);
		expect(run.stderr).toContain('--meta expects key=value');
		expect(tenants).toEqual([]);
	});

	it('gives the key=value suggestion to a malformed --meta whose text says disagree', async () => {
		const run = await runCli([
			'call',
			'note-read',
			'--connect',
			metaUrl,
			'--meta',
			'disagree',
			'-f',
			'json',
		]);
		expectExit(run, 2);
		expect(JSON.parse(run.stdout)).toMatchObject({
			error: { code: 'INVALID_COMMAND_ARGS', suggestion: expect.stringContaining('key=value') },
		});
	});

	it('says how to settle --context and --meta dev.afd/context when they disagree', async () => {
		const run = await runCli([
			'call',
			'note-read',
			'--connect',
			metaUrl,
			'--context',
			'reading',
			'--meta',
			'dev.afd/context=writing',
			'-f',
			'json',
		]);
		expectExit(run, 2);
		expect(JSON.parse(run.stdout)).toMatchObject({
			error: {
				code: 'INVALID_COMMAND_ARGS',
				suggestion: expect.stringContaining('make it match --context'),
			},
		});
	});

	it('stream --meta and --context reach /stream in the body _meta', async () => {
		expectExit(await runCli(['connect', metaUrl]), 0);

		const read = await runCli(['stream', 'note-read', ...tenant, '-f', 'json']);
		expectExit(read, 0);
		expect(chunks(read)).toMatchObject([
			{ type: 'data', data: { tenant: 'acme' } },
			{ type: 'complete' },
		]);
		expect(tenants).toEqual(['acme']);

		// Without a session, /stream applies the context named in _meta to this one stream (#4184).
		const inContext = await runCli([
			'stream',
			'note-read',
			...tenant,
			'--meta',
			'dev.afd/context=reading',
			'-f',
			'json',
		]);
		expectExit(inContext, 0);
		expect(lastChunk(inContext)).toMatchObject({ type: 'complete' });

		const outOfContext = await runCli([
			'stream',
			'note-write',
			...tenant,
			'--context',
			'reading',
			'-f',
			'json',
		]);
		expectExit(outOfContext, 1);
		expect(lastChunk(outOfContext)).toMatchObject({
			type: 'error',
			error: { code: 'COMMAND_NOT_IN_CONTEXT' },
		});
	});

	it("McpClient.stream() runs in the session's context on the http transport", async () => {
		const client = new McpClient({
			url: metaUrl.replace(/\/mcp$/, '/message'),
			transport: 'http',
			autoReconnect: false,
		});
		await client.connect();
		try {
			const meta = { 'dev.example/tenant': 'acme' };
			const entered = await client.call('afd-context-enter', { context: 'reading' }, { meta });
			expect(entered, JSON.stringify(entered)).toMatchObject({ success: true });

			const collect = async (name: string) => {
				const seen: Array<{ type: string; error?: { code: string } }> = [];
				for await (const chunk of client.stream(name, {}, { meta })) seen.push(chunk);
				return seen;
			};
			expect((await collect('note-read')).at(-1)?.type).toBe('complete');
			expect((await collect('note-write')).at(-1)).toMatchObject({
				type: 'error',
				error: { code: 'COMMAND_NOT_IN_CONTEXT' },
			});

			// The session's context wins: a context named in _meta does not override it (#4184).
			const overridden: Array<{ type: string; error?: { code: string } }> = [];
			const writing = { ...meta, 'dev.afd/context': 'writing' };
			for await (const chunk of client.stream('note-write', {}, { meta: writing })) {
				overridden.push(chunk);
			}
			expect(overridden.at(-1)).toMatchObject({
				type: 'error',
				error: { code: 'COMMAND_NOT_IN_CONTEXT' },
			});
		} finally {
			await client.disconnect();
		}
	});

	it('stream --confirm acknowledges a command that asks for confirmation', async () => {
		expectExit(await runCli(['connect', metaUrl]), 0);

		const unconfirmed = await runCli(['stream', 'note-purge', ...tenant, '-f', 'json']);
		expectExit(unconfirmed, 1);
		expect(lastChunk(unconfirmed)).toMatchObject({
			type: 'error',
			error: { code: 'CONFIRMATION_REQUIRED' },
		});

		const confirmed = await runCli([
			'stream',
			'note-purge',
			...tenant,
			'--confirm',
			'note-purge',
			'-f',
			'json',
		]);
		expectExit(confirmed, 0);
		expect(chunks(confirmed)).toMatchObject([
			{ type: 'data', data: { purged: true } },
			{ type: 'complete' },
		]);
	});
});

describe('CliWrapper transport selection against a real server', { timeout: 120_000 }, () => {
	const isolatedEnv = () => ({
		HOME: configHome,
		USERPROFILE: configHome,
		XDG_CONFIG_HOME: configHome,
		APPDATA: configHome,
		FORCE_COLOR: '0',
		NO_COLOR: '1',
		AFD_HEADERS: '',
		PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
	});

	it('connects a /mcp URL over Streamable HTTP with no transport given, and still passes explicit http through', async () => {
		const cliShim = join(configHome, 'afd-cli.mjs');
		await writeFile(
			cliShim,
			`#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(BIN).href)};\n`
		);
		chmodSync(cliShim, 0o755);

		const seenPaths: string[] = [];
		const proxyHandler = createMcpHandler({
			name: 'cli-wrapper-e2e',
			version: '1.0.0',
			commands,
			host: '127.0.0.1',
			port: 0,
			toolStrategy: 'individual',
		});
		let rejectLegacy = true;
		const proxy = createServer((req, res) => {
			const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
			seenPaths.push(`${req.method} ${pathname}`);
			if (
				rejectLegacy &&
				(pathname === '/message' || pathname === '/sse' || pathname === '/health')
			) {
				res.writeHead(404).end();
				return;
			}
			void proxyHandler(req, res);
		});
		await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
		const proxyBaseUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

		try {
			// Default (no transport): /mcp URL connects over Streamable HTTP even when legacy endpoints return 404.
			const defaultWrapper = new CliWrapper({
				cliPath: cliShim,
				serverUrl: `${proxyBaseUrl}/mcp`,
				env: isolatedEnv(),
			});
			const defaultResult = await defaultWrapper.execute('health-ping', { echo: 'via-mcp' });
			expect(defaultResult).toMatchObject({
				success: true,
				result: { success: true, data: { pong: true, echo: 'via-mcp' } },
			});
			expect(seenPaths.some((entry) => entry === 'POST /mcp')).toBe(true);
			expect(
				seenPaths.some((entry) => entry.includes('/message') || entry.includes('/health'))
			).toBe(false);

			// ScenarioExecutor with no transport also connects over Streamable HTTP on /mcp.
			seenPaths.length = 0;
			const executor = new ScenarioExecutor({
				cliPath: cliShim,
				serverUrl: `${proxyBaseUrl}/mcp`,
				env: isolatedEnv(),
			});
			const scenarioResult = await executor.execute({
				name: 'Streamable HTTP scenario',
				description: 'Runs through CliWrapper with no transport option',
				job: 'streamable-http-default',
				tags: ['e2e'],
				steps: [
					{
						command: 'health-ping',
						input: { echo: 'from-scenario' },
						expect: { success: true, data: { pong: true, echo: 'from-scenario' } },
					},
				],
			});
			expect(scenarioResult.outcome).toBe('pass');
			expect(seenPaths.some((entry) => entry === 'POST /mcp')).toBe(true);

			// Plain AFD /message and /sse URLs that worked before still work with no transport given (inferred by the CLI).
			rejectLegacy = false;
			seenPaths.length = 0;
			const defaultMessage = new CliWrapper({
				cliPath: cliShim,
				serverUrl: `${proxyBaseUrl}/message`,
				env: isolatedEnv(),
			});
			expect(await defaultMessage.execute('health-ping', { echo: 'plain-message' })).toMatchObject({
				success: true,
				result: { success: true, data: { pong: true, echo: 'plain-message' } },
			});
			expect(seenPaths.some((entry) => entry === 'POST /message')).toBe(true);

			seenPaths.length = 0;
			const defaultSse = new CliWrapper({
				cliPath: cliShim,
				serverUrl: `${proxyBaseUrl}/sse`,
				env: isolatedEnv(),
			});
			expect(await defaultSse.execute('health-ping', { echo: 'plain-sse' })).toMatchObject({
				success: true,
				result: { success: true, data: { pong: true, echo: 'plain-sse' } },
			});
			expect(seenPaths.some((entry) => entry === 'GET /sse')).toBe(true);
			expect(seenPaths.some((entry) => entry === 'POST /message')).toBe(true);

			// Explicit http overrides URL inference (a /sse URL would otherwise pick sse) and uses /message without opening /sse.
			seenPaths.length = 0;
			const explicitHttp = new CliWrapper({
				cliPath: cliShim,
				serverUrl: `${proxyBaseUrl}/sse`,
				transport: 'http',
				env: isolatedEnv(),
			});
			expect(await explicitHttp.execute('health-ping', { echo: 'explicit-http' })).toMatchObject({
				success: true,
				result: { success: true, data: { pong: true, echo: 'explicit-http' } },
			});
			expect(seenPaths.some((entry) => entry === 'POST /message')).toBe(true);
			expect(seenPaths.some((entry) => entry === 'GET /sse')).toBe(false);
		} finally {
			proxyHandler.dispose();
			proxy.closeAllConnections();
			await new Promise<void>((resolve) => proxy.close(() => resolve()));
		}
	});
});
