import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { AFD_CONTRACT_META_KEY, success } from '@lushly-dev/afd-core';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { postModern, useCleanups } from '../../core/test-support/mcp-http.js';
import { serveMcp, stdioWire } from '../test-support/mcp-clients.js';
import { defineCommand } from './schema.js';
import { createMcpHandler, createSharedHttpRuntime, type McpHandlerOptions } from './server.js';
import {
	createServerCard,
	etagMatches,
	prepareServerCard,
	SERVER_CARD_NEGOTIATED_VERSIONS,
	type ServerCardConfig,
} from './server-card.js';

interface ServerCardHttpVector {
	id: string;
	description: string;
	enabled: boolean;
	method: string;
	path: string;
	headers: Record<string, string>;
	expect: {
		status?: number;
		statusIn?: number[];
		contentType?: string;
		cacheControl?: string;
		cors: boolean;
		hasEtag: boolean;
		bodyNonEmpty?: boolean;
		allow?: string;
	};
}

interface HostValidationVector {
	id: string;
	description: string;
	allowedHosts?: string[];
	host?: string;
	hostParts?: {
		prefix: string;
		repeatChar: string;
		repeatCount: number;
		suffix: string;
	};
	expect: {
		status?: number;
		statusByLanguage?: {
			typescript: number;
			python: number;
			rust: number;
		};
	};
}

interface ServerCardVectors {
	schemaUrl: string;
	schemaSha256: string;
	mediaType: string;
	cacheControl: string;
	validation: Array<{
		id: string;
		description: string;
		config: ServerCardConfig;
		expect: { accepted: boolean; path?: string };
	}>;
	etag: Array<{ id: string; ifNoneMatch: string; etag: string; expect: boolean }>;
	http: ServerCardHttpVector[];
	hostValidation: HostValidationVector[];
}

const VECTORS: ServerCardVectors = JSON.parse(
	readFileSync(new URL('../../../spec/vectors/server-card.json', import.meta.url), 'utf8')
);
const SCHEMA_BYTES = readFileSync(
	new URL('../../../spec/schema/server-card.schema.json', import.meta.url)
);

const SAMPLE_CARD = {
	name: 'io.github.lushly-dev/umbel',
	description: 'Personal MCP host for knowledge, memory and plugins',
	remoteUrl: 'https://umbel.example.com/mcp',
	title: 'AFD Umbel',
	repository: {
		source: 'github',
		url: 'https://github.com/lushly-dev/afd',
		subfolder: 'endpoints/umbel',
	},
};

interface RawResponse {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
}

// node:http, not fetch: the vectors set Host, which fetch forbids.
function send(
	port: number,
	method: string,
	path: string,
	headers: Record<string, string>
): Promise<RawResponse> {
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk: string) => {
				body += chunk;
			});
			res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
		});
		req.on('error', reject);
		req.end();
	});
}

async function withServer<T>(
	options: Parameters<typeof createMcpHandler>[0],
	fn: (port: number) => Promise<T>
): Promise<T> {
	const handler = createMcpHandler(options);
	const server: Server = createServer((req, res) => {
		void handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	try {
		return await fn(port);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await handler.dispose();
	}
}

describe('spec/vectors/server-card.json', () => {
	// The first missing response pinned before SC1–SC7 were implemented (#4955): a configured
	// card served on GET <mcp-path>/server-card, with its body checked field by field.
	const first = VECTORS.http.find((tc) => tc.id === 'get-200-with-cors-and-etag');
	if (!first) throw new Error('vector get-200-with-cors-and-etag is missing');

	it(`${first.id}: ${first.description}`, async () => {
		await withServer(
			{
				name: 'card-vectors',
				version: '1.2.3',
				commands: [],
				toolStrategy: 'individual',
				instances: 'single',
				serverCard: SAMPLE_CARD,
			},
			async (port) => {
				const res = await send(port, first.method, first.path, first.headers);
				expect(res.status).toBe(first.expect.status);
				expect(res.headers['content-type']).toBe(VECTORS.mediaType);
				expect(res.headers['cache-control']).toBe(VECTORS.cacheControl);
				expect(res.headers['access-control-allow-origin']).toBe('*');
				// SC5, from the received bytes: not from the helper that produced the header.
				const digest = createHash('sha256').update(res.body, 'utf8').digest('hex');
				expect(res.headers.etag).toBe(`"${digest.slice(0, 32)}"`);
				const card = JSON.parse(res.body) as Record<string, unknown>;
				expect(card).toMatchObject({
					name: SAMPLE_CARD.name,
					description: SAMPLE_CARD.description,
					title: SAMPLE_CARD.title,
					repository: SAMPLE_CARD.repository,
				});
			}
		);
	});
});

const BASE_OPTIONS = {
	name: 'card-vectors',
	version: '1.2.3',
	commands: [],
	toolStrategy: 'individual',
	instances: 'single',
} satisfies McpHandlerOptions;

const CORS_HEADERS = {
	'access-control-allow-origin': '*',
	'access-control-allow-methods': 'GET, HEAD, OPTIONS',
	'access-control-allow-headers': 'Content-Type, If-None-Match',
	'access-control-expose-headers': 'ETag',
};

function expectNoCors(headers: RawResponse['headers']): void {
	for (const name of Object.keys(CORS_HEADERS)) expect(headers[name]).toBeUndefined();
}

/** Write `head` (and `body`) verbatim on a socket: for requests node:http will not build. */
function sendRaw(port: number, head: Buffer | string, body = ''): Promise<RawResponse> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1');
		const chunks: Buffer[] = [];
		socket.on('data', (chunk: Buffer) => chunks.push(chunk));
		socket.on('error', reject);
		socket.on('end', () => {
			const text = Buffer.concat(chunks).toString('latin1');
			const [headText = '', ...rest] = text.split('\r\n\r\n');
			const [statusLine = '', ...lines] = headText.split('\r\n');
			const headers: RawResponse['headers'] = {};
			for (const line of lines) {
				const colon = line.indexOf(':');
				headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
			}
			resolve({ status: Number(statusLine.split(' ')[1]), headers, body: rest.join('\r\n\r\n') });
		});
		socket.write(head);
		socket.end(body);
	});
}

function schemaValidator() {
	const ajv = new Ajv2020({ allErrors: true, strict: false });
	// JSON Schema's `uri` is an RFC 3986 URI, which WHATWG `URL` is not (it refuses IPvFuture).
	ajv.addFormat('uri', /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s"<>\\^`{|}]*$/);
	ajv.addSchema(JSON.parse(SCHEMA_BYTES.toString('utf8')), 'server-card.schema.json');
	const validate = ajv.getSchema('server-card.schema.json#/$defs/ServerCard');
	if (!validate) throw new Error('ServerCard definition missing from the vendored schema');
	return { validate, errors: () => ajv.errorsText(validate.errors) };
}

describe('spec/vectors/server-card.json validation (SC1, SC2)', () => {
	it('the vendored schema matches the pinned SHA-256', () => {
		expect(createHash('sha256').update(SCHEMA_BYTES).digest('hex')).toBe(VECTORS.schemaSha256);
	});

	const schema = schemaValidator();
	for (const tc of VECTORS.validation) {
		it(`${tc.id}: ${tc.description}`, () => {
			if (!tc.expect.accepted) {
				expect(() => createServerCard(tc.config)).toThrow(/^\[AFD\] server card /);
				return;
			}
			const card = createServerCard(tc.config);
			if (tc.expect.path) expect(card.path).toBe(tc.expect.path);
			const prepared = prepareServerCard(tc.config, '1.2.3');
			const doc = JSON.parse(prepared.bytes.toString('utf8')) as Record<string, unknown>;
			expect(schema.validate(doc), schema.errors()).toBe(true);
			expect(doc.$schema).toBe(VECTORS.schemaUrl);
			for (const forbidden of ['tools', 'resources', 'prompts', 'commands', 'spaces', 'plugins']) {
				expect(doc).not.toHaveProperty(forbidden);
			}
		});
	}

	it('fills an unset version from the server and keeps an explicit empty one', () => {
		const card = { ...SAMPLE_CARD };
		const filled = JSON.parse(prepareServerCard(card, '1.2.3').bytes.toString('utf8'));
		expect(filled.version).toBe('1.2.3');
		const withheld = JSON.parse(
			prepareServerCard({ ...card, version: '' }, '1.2.3').bytes.toString('utf8')
		);
		expect(withheld.version).toBe('');
	});

	it('an invalid card fails server construction (SC2), leaving no listener on a shared bus', () => {
		const subscribe = vi.fn(() => () => {});
		const options = {
			...BASE_OPTIONS,
			resources: { list: () => [], read: () => undefined },
			resourceSubscriptions: { enabled: true as const, bus: { publish() {}, subscribe } },
		};
		createMcpHandler(options);
		expect(subscribe).toHaveBeenCalledTimes(1);
		expect(() =>
			createMcpHandler({ ...options, serverCard: { ...SAMPLE_CARD, name: 'umbel' } })
		).toThrow(/^\[AFD\] server card name/);
		expect(subscribe).toHaveBeenCalledTimes(1);
	});
});

describe('spec/vectors/server-card.json etag (SC5)', () => {
	for (const tc of VECTORS.etag) {
		it(tc.id, () => {
			expect(etagMatches(tc.ifNoneMatch, tc.etag)).toBe(tc.expect);
		});
	}
});

describe('spec/vectors/server-card.json http (SC3 to SC6)', () => {
	const expected = prepareServerCard(SAMPLE_CARD, BASE_OPTIONS.version);

	for (const tc of VECTORS.http) {
		it(`${tc.id}: ${tc.description}`, async () => {
			await withServer(
				{ ...BASE_OPTIONS, ...(tc.enabled ? { serverCard: SAMPLE_CARD } : {}) },
				async (port) => {
					const headers = Object.fromEntries(
						Object.entries(tc.headers).map(([k, v]) => [k, v === '$ETAG' ? expected.etag : v])
					);
					const res = await send(port, tc.method, tc.path, headers);
					const want = tc.expect;
					if (want.status !== undefined) expect(res.status).toBe(want.status);
					if (want.statusIn) expect(want.statusIn).toContain(res.status);
					if (want.contentType) expect(res.headers['content-type']).toBe(want.contentType);
					if (want.cacheControl) expect(res.headers['cache-control']).toBe(want.cacheControl);
					if (want.allow) expect(res.headers.allow).toBe(want.allow);
					if (want.cors) expect(res.headers).toMatchObject(CORS_HEADERS);
					else expectNoCors(res.headers);
					if (want.hasEtag) expect(res.headers.etag).toBe(expected.etag);
					else expect(res.headers.etag).toBeUndefined();
					if (want.bodyNonEmpty === true) {
						expect(Buffer.from(res.body, 'utf8').equals(expected.bytes)).toBe(true);
					}
					if (want.bodyNonEmpty === false) expect(res.body).toBe('');
					if ([200, 204, 304].includes(res.status)) {
						expect(res.headers['x-content-type-options']).toBe('nosniff');
					}
					if (res.status === 200) {
						expect(Number(res.headers['content-length'])).toBe(expected.bytes.length);
					}
					if (res.status === 405) expect(res.headers['cache-control']).toBe('no-store');
				}
			);
		});
	}

	it('advertises every protocol version the server negotiates by default', () => {
		const doc = expected.document as { remotes: Array<{ supportedProtocolVersions: string[] }> };
		expect(doc.remotes[0]?.supportedProtocolVersions).toEqual([...SERVER_CARD_NEGOTIATED_VERSIONS]);
		expect(SERVER_CARD_NEGOTIATED_VERSIONS).toContain('2026-07-28');
		expect(SERVER_CARD_NEGOTIATED_VERSIONS).toContain('2025-11-25');
	});
});

function resolveVectorHost(tc: HostValidationVector): string {
	if (tc.host !== undefined) return tc.host;
	if (!tc.hostParts) throw new Error(`hostValidation vector ${tc.id} missing host/hostParts`);
	return `${tc.hostParts.prefix}${tc.hostParts.repeatChar.repeat(tc.hostParts.repeatCount)}${tc.hostParts.suffix}`;
}

describe('spec/vectors/server-card.json hostValidation (SC6)', () => {
	for (const tc of VECTORS.hostValidation) {
		it(`${tc.id}: ${tc.description}`, async () => {
			const hostHeader = resolveVectorHost(tc);
			const expectedStatus = tc.expect.status ?? tc.expect.statusByLanguage?.typescript;
			if (expectedStatus === undefined) {
				throw new Error(`hostValidation vector ${tc.id} missing expected status`);
			}
			const serverOptions: McpHandlerOptions = {
				...BASE_OPTIONS,
				serverCard: SAMPLE_CARD,
				...(tc.allowedHosts !== undefined ? { allowedHosts: tc.allowedHosts } : {}),
			};
			await withServer(serverOptions, async (port) => {
				const head = Buffer.from(
					`GET /mcp/server-card HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
					'utf8'
				);
				const res = await sendRaw(port, head);
				expect(res.status).toBe(expectedStatus);
				if (expectedStatus === 200) {
					expect(res.headers).toMatchObject(CORS_HEADERS);
				} else {
					expectNoCors(res.headers);
					expect(res.headers.etag).toBeUndefined();
				}
			});
		});
	}
});

describe('server-card routing and request checks (SC1, SC4, SC6)', () => {
	const withCard = { ...BASE_OPTIONS, serverCard: SAMPLE_CARD };

	it('serves only <mcp-path>/server-card: not /server-card beside /mcp', async () => {
		await withServer(withCard, async (port) => {
			const res = await send(port, 'GET', '/server-card', { Host: 'localhost' });
			expect(res.status).not.toBe(200);
			expectNoCors(res.headers);
		});
	});

	it('derives a nested route from the remote URL path', async () => {
		await withServer(
			{ ...BASE_OPTIONS, serverCard: { ...SAMPLE_CARD, remoteUrl: 'https://x.example/v1/mcp/' } },
			async (port) => {
				const res = await send(port, 'GET', '/v1/mcp/server-card', { Host: 'localhost' });
				expect(res.status).toBe(200);
			}
		);
	});

	it('answers a query-string request on the card route', async () => {
		await withServer(withCard, async (port) => {
			const res = await send(port, 'GET', '/mcp/server-card?x=1', { Host: 'localhost' });
			expect(res.status).toBe(200);
		});
	});

	it.each([
		['a missing Host', 'GET /mcp/server-card HTTP/1.1\r\nConnection: close\r\n\r\n'],
		[
			'repeated Host headers',
			'GET /mcp/server-card HTTP/1.1\r\nHost: localhost\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		],
		[
			'an empty port',
			'GET /mcp/server-card HTTP/1.1\r\nHost: localhost:\r\nConnection: close\r\n\r\n',
		],
		[
			'a non-numeric port',
			'GET /mcp/server-card HTTP/1.1\r\nHost: localhost:abc\r\nConnection: close\r\n\r\n',
		],
		[
			'userinfo in Host',
			'GET /mcp/server-card HTTP/1.1\r\nHost: user@localhost\r\nConnection: close\r\n\r\n',
		],
		[
			'a non-ASCII Host',
			'GET /mcp/server-card HTTP/1.1\r\nHost: café.example\r\nConnection: close\r\n\r\n',
		],
		[
			'an absolute-form target',
			'GET http://localhost/mcp/server-card HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		],
	])('refuses %s with 400 and no CORS or card bytes', async (_label, head) => {
		await withServer(withCard, async (port) => {
			const res = await sendRaw(port, head);
			expect(res.status).toBe(400);
			expectNoCors(res.headers);
			expect(res.headers.etag).toBeUndefined();
		});
	});

	it('refuses a body over maxBodyBytes with 413 and no CORS', async () => {
		await withServer({ ...withCard, maxBodyBytes: 16 }, async (port) => {
			const body = 'x'.repeat(64);
			const res = await sendRaw(
				port,
				`GET /mcp/server-card HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
				body
			);
			expect(res.status).toBe(413);
			expectNoCors(res.headers);
		});
	});

	it('counts a body the host already read against maxBodyBytes', async () => {
		const handler = createMcpHandler({ ...withCard, maxBodyBytes: 16 });
		const server: Server = createServer((req, res) => {
			void handler(req, res, 'x'.repeat(64));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		try {
			const { port } = server.address() as AddressInfo;
			const res = await send(port, 'GET', '/mcp/server-card', { Host: 'localhost' });
			expect(res.status).toBe(413);
			expectNoCors(res.headers);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await handler.dispose();
		}
	});

	it('matches If-None-Match beside an obs-text tag in the same list', async () => {
		const { etag } = prepareServerCard(SAMPLE_CARD, BASE_OPTIONS.version);
		await withServer(withCard, async (port) => {
			const head = Buffer.concat([
				Buffer.from('GET /mcp/server-card HTTP/1.1\r\nHost: localhost\r\nIf-None-Match: "caf'),
				Buffer.from([0xe9]),
				Buffer.from(`", ${etag}\r\nConnection: close\r\n\r\n`),
			]);
			const res = await sendRaw(port, head);
			expect(res.status).toBe(304);
			expect(res.headers['access-control-allow-origin']).toBe('*');
		});
	});

	it('adds no CORS header to /mcp, even for a refused foreign origin', async () => {
		await withServer(withCard, async (port) => {
			const res = await send(port, 'POST', '/mcp', {
				Host: 'localhost',
				Origin: 'https://catalog.example.org',
				'Content-Type': 'application/json',
			});
			expect(res.status).toBe(403);
			expectNoCors(res.headers);
		});
	});

	it('keeps the wildcard on the card route when the cors option is on', async () => {
		await withServer({ ...withCard, cors: true }, async (port) => {
			const res = await send(port, 'GET', '/mcp/server-card', {
				Host: 'localhost',
				Origin: 'https://catalog.example.org',
			});
			expect(res.status).toBe(200);
			expect(res.headers).toMatchObject(CORS_HEADERS);
			expect(res.headers.vary).toBeUndefined();
		});
	});

	describe('with authorization', () => {
		const auth = {
			resource: 'https://umbel.example.com/mcp',
			authorizationServers: ['https://auth.example.test'],
			verifier: { verify: async () => ({ ok: false as const }) },
		} as unknown as McpHandlerOptions['auth'];

		it('serves GET, HEAD and OPTIONS without a token, behind Host validation', async () => {
			await withServer({ ...withCard, auth }, async (port) => {
				for (const method of ['GET', 'HEAD']) {
					const res = await send(port, method, '/mcp/server-card', { Host: 'localhost' });
					expect(res.status).toBe(200);
					expect(res.headers['www-authenticate']).toBeUndefined();
				}
				const pre = await send(port, 'OPTIONS', '/mcp/server-card', { Host: 'localhost' });
				expect(pre.status).toBe(204);
				const evil = await send(port, 'GET', '/mcp/server-card', { Host: 'evil.example.net' });
				expect(evil.status).toBe(403);
				expectNoCors(evil.headers);
				const mcp = await send(port, 'POST', '/mcp', {
					Host: 'localhost',
					'Content-Type': 'application/json',
				});
				expect(mcp.status).toBe(401);
				expectNoCors(mcp.headers);
			});
		});
	});
});

describe('server-card contract advertisement (SC7)', () => {
	const cleanups = useCleanups();
	const ping = defineCommand({
		name: 'card-ping',
		description: 'Ping',
		expose: { mcp: true },
		input: z.object({}),
		async handler() {
			return success({});
		},
	});
	const options = { ...BASE_OPTIONS, commands: [ping], host: '127.0.0.1' };

	async function httpProfiles(serverOptions: McpHandlerOptions) {
		const { url } = await serveMcp(cleanups, serverOptions);
		const res = await postModern<{ _meta?: Record<string, unknown> }>(url, 'server/discover', {});
		expect(res.status).toBe(200);
		const contract = res.body.result?._meta?.[AFD_CONTRACT_META_KEY] as {
			profiles: Record<string, unknown>;
		};
		return contract.profiles;
	}

	it('advertises server-card 1.0 over HTTP when a card is configured', async () => {
		const profiles = await httpProfiles({ ...options, serverCard: SAMPLE_CARD });
		expect(profiles['server-card']).toEqual({ version: '1.0' });
	});

	it('does not advertise server-card over HTTP without a card', async () => {
		const profiles = await httpProfiles(options);
		expect(profiles['server-card']).toBeUndefined();
	});

	it('does not advertise server-card on stdio, card or not', async () => {
		const runtime = createSharedHttpRuntime({ ...options, serverCard: SAMPLE_CARD });
		cleanups.push(() => runtime.dispose());
		const wire = await stdioWire(cleanups, runtime.modernDeps, runtime.contextState);
		await wire.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'server/discover',
			params: {
				_meta: {
					'io.modelcontextprotocol/protocolVersion': '2026-07-28',
					'io.modelcontextprotocol/clientCapabilities': {},
				},
			},
		});
		const reply = await wire.reply(1);
		const result = reply?.result as { _meta?: Record<string, { profiles: object }> };
		expect(result._meta?.[AFD_CONTRACT_META_KEY]?.profiles).not.toHaveProperty('server-card');
	});
});
