/**
 * `violet --service <service>` (#3715): commands go to a hosted service's command route with the API
 * key in X-API-Key, the service's CommandResult comes back as it was sent, and the key is never
 * shown. These run against a stub service on 127.0.0.1; endpoints/violet-service's live gate runs
 * the same CLI against the real one. The keys are made up for the test.
 */

import fs from 'node:fs';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { initializeCore } from '@lushly-dev/violet-afd';
import chalk from 'chalk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabases, createCLI } from './cli.js';
import {
	HOSTED_API_KEY_ENV,
	callHosted,
	parseHostedUrl,
	readHostedApiKey,
	redact,
	resolveHostedTarget,
} from './hosted.js';

const KEY = 'vlt_test_hosted_key_0123456789abcdef0123456789';

describe('parseHostedUrl', () => {
	it('points at the command route under the address, keeping a path prefix', () => {
		expect(String(parseHostedUrl('https://violet.example.com'))).toBe(
			'https://violet.example.com/api/v1/command',
		);
		expect(String(parseHostedUrl('https://example.com/violet/?x=1#y'))).toBe(
			'https://example.com/violet/api/v1/command',
		);
		expect(String(parseHostedUrl('http://127.0.0.1:3000'))).toBe(
			'http://127.0.0.1:3000/api/v1/command',
		);
	});

	it('refuses plain http to another machine, which would send the key unencrypted', () => {
		expect(parseHostedUrl('http://violet.example.com')).toMatchObject({
			success: false,
			error: { code: 'INVALID_INPUT', suggestion: expect.stringContaining('https') },
		});
	});

	it('refuses credentials in the URL without repeating them', () => {
		const result = parseHostedUrl('https://user:hunter2-secret@violet.example.com');
		expect(result).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
		expect(JSON.stringify(result)).not.toContain('hunter2-secret');
	});

	it('refuses an address that is not http or https, or not a URL', () => {
		expect(parseHostedUrl('file:///etc/passwd')).toMatchObject({ success: false });
		expect(parseHostedUrl('violet.example.com')).toMatchObject({ success: false });
		expect(parseHostedUrl('')).toMatchObject({ success: false });
	});

	it('does not repeat an address it cannot parse, which may hold a credential', () => {
		const result = parseHostedUrl('https://u:hunter2-secret@');
		expect(result).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
		expect(JSON.stringify(result)).not.toContain('hunter2-secret');
	});
});

describe('readHostedApiKey', () => {
	it('reads VIOLET_API_KEY, or a file instead, trimmed', () => {
		expect(readHostedApiKey({}, { [HOSTED_API_KEY_ENV]: ` ${KEY}\n` })).toBe(KEY);
		const read = vi.fn(() => `${KEY}\n`);
		expect(readHostedApiKey({ apiKeyFile: 'key.txt' }, {}, read)).toBe(KEY);
		expect(read).toHaveBeenCalledWith('key.txt');
		expect(readHostedApiKey({ apiKeyFile: '-' }, {}, read)).toBe(KEY);
		expect(read).toHaveBeenLastCalledWith(0);
	});

	it('asks for a key when there is none, saying where to put it', () => {
		expect(readHostedApiKey({}, {})).toMatchObject({
			success: false,
			error: { code: 'UNAUTHORIZED', suggestion: expect.stringContaining(HOSTED_API_KEY_ENV) },
		});
	});

	it('refuses a file with more than the key in it', () => {
		const read = () => `${KEY}\nsomething else\n`;
		expect(readHostedApiKey({ apiKeyFile: 'k' }, {}, read)).toMatchObject({ success: false });
	});
});

describe('callHosted', () => {
	const target = { endpoint: new URL('https://violet.example.com/api/v1/command'), apiKey: KEY };

	it('posts the command with the key in X-API-Key and returns the result unchanged', async () => {
		const sent = {
			success: false,
			error: {
				code: 'INSUFFICIENT_SCOPE',
				message: 'API key is missing required scope: tokens:write',
				suggestion: 'Use a key with tokens:write',
				details: { scopes: ['tokens:write'] },
			},
			meta: { requestId: 'req-1' },
		};
		const fetch = vi.fn(async () => new Response(JSON.stringify(sent), { status: 403 }));
		const result = await callHosted(
			target,
			'violet-token-override',
			{ nodeId: 'n' },
			{
				mutation: true,
				fetch,
			},
		);
		expect(result).toEqual(sent);
		const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
		expect(String(url)).toBe('https://violet.example.com/api/v1/command');
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>)['X-API-Key']).toBe(KEY);
		expect(init.redirect).toBe('error');
		expect(JSON.parse(String(init.body))).toEqual({
			command: 'violet-token-override',
			input: { nodeId: 'n' },
		});
	});

	it('never shows the key, even when an answer contains it', async () => {
		const fetch = vi.fn(
			async () =>
				new Response(
					JSON.stringify({ success: false, error: { code: 'X', message: `bad key ${KEY}` } }),
				),
		);
		const result = await callHosted(target, 'violet-node-list', {}, { mutation: false, fetch });
		expect(JSON.stringify(result)).not.toContain(KEY);
		expect(result.error?.message).toContain('[redacted]');
	});

	it('finds a key holding quotes or backslashes, which JSON text would escape', () => {
		const odd = 'vlt_"quoted"\\back\\slash_0123456789abcdef';
		const result = redact(
			{ success: false, error: { code: 'X', message: `bad ${odd}`, details: { [odd]: [odd] } } },
			odd,
		);
		expect(JSON.stringify(result)).not.toContain(JSON.stringify(odd).slice(1, -1));
		expect(result.error.message).toBe('bad [redacted]');
		expect(result.error.details).toEqual({ '[redacted]': ['[redacted]'] });
	});

	it('says the service could not be reached, and why', async () => {
		const fetch = vi.fn(async () => {
			throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
		});
		const result = await callHosted(target, 'violet-token-override', {}, { mutation: true, fetch });
		expect(result).toMatchObject({
			success: false,
			error: { code: 'CONNECTION_ERROR', retryable: true, suggestion: expect.any(String) },
		});
		expect(result.error?.message).toContain('ECONNREFUSED');
	});

	it('does not claim a write failed when the connection broke after it was sent', async () => {
		const fetch = vi.fn(async () => {
			throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
		});
		const write = await callHosted(target, 'violet-token-override', {}, { mutation: true, fetch });
		expect(write.error?.code).toBe('OUTCOME_UNKNOWN');
		const read = await callHosted(target, 'violet-node-list', {}, { mutation: false, fetch });
		expect(read.error?.code).toBe('CONNECTION_ERROR');
	});

	it('reports an answer that is not a command result', async () => {
		const fetch = vi.fn(async () => new Response('<html>Bad gateway</html>', { status: 502 }));
		const write = await callHosted(target, 'violet-import-tree', {}, { mutation: true, fetch });
		expect(write).toMatchObject({ success: false, error: { code: 'OUTCOME_UNKNOWN' } });
		expect(write.error?.message).toContain('502');
		const read = await callHosted(target, 'violet-node-list', {}, { mutation: false, fetch });
		expect(read).toMatchObject({ success: false, error: { code: 'SERVICE_UNAVAILABLE' } });
	});
});

/** A stand-in for the service's command route: records each request and answers from `reply`. */
describe('violet --service', () => {
	let server: Server;
	let url: string;
	let requests: Array<{ path: string; headers: IncomingMessage['headers']; body: unknown }>;
	let reply: (body: { command: string }) => { status: number; body: unknown };
	let logs: string[];
	let errors: string[];
	let previousChalkLevel: typeof chalk.level;
	let previousKey: string | undefined;

	beforeAll(async () => {
		initializeCore();
		previousChalkLevel = chalk.level;
		chalk.level = 0;
		server = createServer((req, res) => {
			let raw = '';
			req.on('data', (chunk) => {
				raw += chunk;
			});
			req.on('end', () => {
				const body = JSON.parse(raw);
				requests.push({ path: req.url ?? '', headers: req.headers, body });
				const answer = reply(body);
				res.writeHead(answer.status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify(answer.body));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		chalk.level = previousChalkLevel;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	beforeEach(() => {
		requests = [];
		logs = [];
		errors = [];
		reply = ({ command }) => ({
			status: 200,
			body: { success: true, data: { ran: command }, meta: { requestId: 'req-1' } },
		});
		previousKey = process.env[HOSTED_API_KEY_ENV];
		process.env[HOSTED_API_KEY_ENV] = KEY;
		process.exitCode = undefined;
		vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			logs.push(args.join(' '));
		});
		vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			errors.push(args.join(' '));
		});
		vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new Error(`process.exit(${code})`);
		}) as never);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
		if (previousKey === undefined) delete process.env[HOSTED_API_KEY_ENV];
		else process.env[HOSTED_API_KEY_ENV] = previousKey;
		closeDatabases();
	});

	const run = (...args: string[]) => createCLI(true).parseAsync(['node', 'violet', ...args]);

	it('sends a generated command to the service with the key, opening no database', async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'violet-hosted-'));
		vi.spyOn(os, 'homedir').mockReturnValue(home);
		try {
			await run(
				'--service',
				url,
				'--json',
				'token',
				'override',
				'--node-id',
				'n1',
				'--token-id',
				'c',
				'--value',
				'#000',
			);
			expect(requests).toHaveLength(1);
			expect(requests[0]).toMatchObject({
				path: '/api/v1/command',
				headers: { 'x-api-key': KEY },
				body: {
					command: 'violet-token-override',
					input: { nodeId: 'n1', tokenId: 'c', value: '#000' },
				},
			});
			expect(JSON.parse(logs.join('\n'))).toEqual({
				success: true,
				data: { ran: 'violet-token-override' },
				meta: { requestId: 'req-1' },
			});
			// No local database was made
			expect(fs.existsSync(path.join(home, '.violet'))).toBe(false);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it('runs `call` on the service too', async () => {
		const input = { files: [{ name: 'a.tokens.json', content: '{}' }] };
		await run(
			'--service',
			url,
			'--json',
			'call',
			'violet-import-tree',
			'-i',
			JSON.stringify(input),
		);
		expect(requests[0].body).toEqual({ command: 'violet-import-tree', input });
	});

	it("passes the service's refusal on intact, suggestion included, and exits 1", async () => {
		const refusal = {
			success: false,
			error: {
				code: 'INSUFFICIENT_SCOPE',
				message: 'API key is missing required scope: tokens:write',
				suggestion: "Use a key with 'tokens:write'",
				retryable: false,
				details: { scopes: ['tokens:write'] },
			},
			meta: { requestId: 'req-2' },
		};
		reply = () => ({ status: 403, body: refusal });
		await expect(
			run('--service', url, '--json', 'call', 'violet-token-override', '-i', '{"nodeId":"n"}'),
		).rejects.toThrow('process.exit(1)');
		expect(JSON.parse(logs.join('\n'))).toEqual(refusal);

		// Without --json the person reading it gets the suggestion too
		logs.length = 0;
		await expect(
			run('--service', url, 'call', 'violet-token-override', '-i', '{}'),
		).rejects.toThrow('process.exit(1)');
		expect(logs.join('\n')).toContain("Use a key with 'tokens:write'");
	});

	it('never prints the key, in --json, plain output or an error', async () => {
		reply = () => ({
			status: 500,
			body: { success: false, error: { code: 'INTERNAL_ERROR', message: `echo ${KEY}` } },
		});
		for (const json of [['--json'], []]) {
			await expect(run('--service', url, ...json, 'call', 'violet-node-list')).rejects.toThrow();
		}
		const shown = [...logs, ...errors].join('\n');
		expect(shown).not.toContain(KEY);
		expect(shown).toContain('[redacted]');
	});

	it('reads the key from --api-key-file instead of the environment', async () => {
		delete process.env[HOSTED_API_KEY_ENV];
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'violet-hosted-key-'));
		const file = path.join(dir, 'key');
		fs.writeFileSync(file, `${KEY}\n`);
		try {
			await run('--service', url, '--api-key-file', file, '--json', 'call', 'violet-node-list');
			expect(requests[0].headers['x-api-key']).toBe(KEY);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('stops before sending anything without a key', async () => {
		delete process.env[HOSTED_API_KEY_ENV];
		await expect(run('--service', url, '--json', 'call', 'violet-node-list')).rejects.toThrow(
			'process.exit(1)',
		);
		expect(requests).toEqual([]);
		expect(JSON.parse(logs.join('\n')).error).toMatchObject({
			code: 'UNAUTHORIZED',
			suggestion: expect.stringContaining(HOSTED_API_KEY_ENV),
		});
	});

	it('refuses a local database option beside --service, and --api-key-file without it', async () => {
		for (const args of [
			['--service', url, '--memory', 'call', 'violet-node-list'],
			['--service', url, '--db', 'x.db', 'call', 'violet-node-list'],
			['--api-key-file', 'k', 'call', 'violet-node-list'],
		]) {
			logs.length = 0;
			await expect(run('--json', ...args), args.join(' ')).rejects.toThrow('process.exit(1)');
			expect(JSON.parse(logs.join('\n')).error.code).toBe('INVALID_INPUT');
		}
		expect(requests).toEqual([]);
	});

	it('refuses a host command that needs a local database rather than ignoring --service', async () => {
		await expect(run('--service', url, '--json', 'init')).rejects.toThrow('process.exit(1)');
		expect(JSON.parse(logs.join('\n')).error.code).toBe('UNSUPPORTED_OPTION');
		expect(requests).toEqual([]);
	});

	it('refuses an empty --service rather than falling back to a local database', async () => {
		for (const args of [
			['--service', '', '--json', 'call', 'violet-node-list'],
			['--service', '', '--memory', '--json', 'call', 'violet-node-list'],
		]) {
			logs.length = 0;
			await expect(run(...args), args.join(' ')).rejects.toThrow('process.exit(1)');
			expect(JSON.parse(logs.join('\n')).error.code).toBe('INVALID_INPUT');
		}
		expect(requests).toEqual([]);
	});

	it("gives no command an option named like a global one, so a command's own flag is never captured (#3820)", () => {
		const program = createCLI(true);
		const globals = new Set(program.options.map((option) => option.long));
		expect(globals).toContain('--from');
		expect(globals).toContain('--service');
		const clashes: string[] = [];
		const walk = (command: typeof program, path: string[]) => {
			for (const sub of command.commands) {
				for (const option of sub.options) {
					if (option.long && globals.has(option.long)) {
						clashes.push(`${[...path, sub.name()].join(' ')} ${option.long}`);
					}
				}
				walk(sub, [...path, sub.name()]);
			}
		};
		walk(program, []);
		expect(clashes).toEqual([]);
	});

	it("keeps a webhook's own --url a webhook address, never the service", async () => {
		await run(
			'--memory',
			'--json',
			'webhooks',
			'register',
			'--url',
			url,
			'--events',
			'token.updated',
		);
		expect(requests).toEqual([]);
		expect(JSON.parse(logs.join('\n'))).toMatchObject({
			success: true,
			data: { webhook: { url } },
		});
	});

	it('answers input that is not JSON with a command result, not a stack trace', async () => {
		await expect(
			run('--service', url, '--json', 'call', 'violet-token-override', '-i', `{"value":"${KEY}"`),
		).rejects.toThrow('process.exit(1)');
		const result = JSON.parse(logs.join('\n'));
		expect(result.error).toMatchObject({ code: 'INVALID_INPUT', suggestion: expect.any(String) });
		expect(logs.join('\n')).not.toContain(KEY);
		expect(requests).toEqual([]);
	});

	it("shows the service's suggestion for a command it refuses, even one with its own formatter", async () => {
		reply = () => ({
			status: 403,
			body: {
				success: false,
				error: {
					code: 'COMMAND_NOT_ALLOWED',
					message: 'doctor is not available over HTTP',
					suggestion: 'Run it with the Violet CLI on your own machine',
				},
			},
		});
		await expect(run('--service', url, 'doctor')).rejects.toThrow('process.exit(1)');
		expect(logs.join('\n')).toContain('Run it with the Violet CLI on your own machine');
	});

	it('keeps the offline key commands on this machine', async () => {
		await run(
			'--service',
			url,
			'--json',
			'apikeys',
			'create',
			'--id',
			'ci',
			'--name',
			'CI',
			'--scopes',
			'read',
		);
		expect(requests).toEqual([]);
		expect(JSON.parse(logs.join('\n')).success).toBe(true);
	});

	it.each(['apikeys.create', 'violet-key-seed'])(
		'never sends a key seed called as %s to the service (#1781)',
		async (name) => {
			// `call` has no offline database of its own, so it refuses locally; what matters is that
			// the seed's input never leaves the machine under the old name either
			await expect(
				run(
					'--service',
					url,
					'--json',
					'call',
					name,
					'-i',
					JSON.stringify({ id: 'ci', name: 'CI', scopes: ['read'] }),
				),
			).rejects.toThrow('process.exit(1)');
			expect(requests).toEqual([]);
		},
	);

	it('resolves the target the same way the commands do', () => {
		expect(resolveHostedTarget({ service: url }, { [HOSTED_API_KEY_ENV]: KEY })).toMatchObject({
			apiKey: KEY,
		});
	});
});
