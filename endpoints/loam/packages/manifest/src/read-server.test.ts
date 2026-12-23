import { describe, expect, it } from 'vitest';
import { readSchema } from '../scripts/compile.mjs';
import {
	isLoopbackHost,
	readServerConfig,
	SERVER_ADMITTED_KEYS_V1,
	SERVER_DISCOVERY_V1,
	SERVER_LIMITS_V1,
	siteOf,
} from './server.js';

const BASE = {
	server_version: 1,
	origin: 'https://loam.example.com',
	listen: '127.0.0.1:8443',
	data: '/var/lib/loam',
};

const codes = (json: unknown) => {
	const read = readServerConfig(json);
	return read.ok ? [] : read.refusals.map(({ code, key }) => `${code} ${key}`);
};

describe('P6-E1: the server configuration, version 1 (3.2)', () => {
	it('P6-E1: reads the smallest file, with the defaults of [limits] and [discovery]', () => {
		const read = readServerConfig(BASE);
		expect(read.ok).toBe(true);
		if (!read.ok) return;
		expect(read.limits).toEqual(SERVER_LIMITS_V1);
		expect(read.limits.request_body_bytes).toBe(1_048_576);
		expect(read.discovery).toEqual(SERVER_DISCOVERY_V1);
		expect(read.discovery).toEqual({ server_card: true, ai_catalog: false, agent_guide: false });
		expect(read.backups).toEqual({ enabled: true, interval_hours: 24, keep: 7 });
		expect(read.skills).toEqual({ emit: true });
	});

	it('P8-S2: reads [skills] emit boolean and refuses unknown keys under [skills]', () => {
		const off = readServerConfig({ ...BASE, skills: { emit: false } });
		expect(off.ok).toBe(true);
		if (off.ok) expect(off.skills).toEqual({ emit: false });

		const on = readServerConfig({ ...BASE, skills: { emit: true } });
		expect(on.ok).toBe(true);
		if (on.ok) expect(on.skills).toEqual({ emit: true });

		expect(codes({ ...BASE, skills: { emit: 'no' } })).toContain('HOST_CONFIG_INVALID skills.emit');
		expect(codes({ ...BASE, skills: { extra: true } })).toContain(
			'HOST_CONFIG_INVALID skills.extra'
		);
	});

	it('P6-E1: reads the full example of 3.2', () => {
		const read = readServerConfig({
			...BASE,
			listen: '127.0.0.1:8443',
			tls: { cert_file: '/etc/loam/fullchain.pem', key_file: '/etc/loam/privkey.pem' },
			sandbox: { origin: 'https://loam-sandbox.example.net', listen: '127.0.0.1:8444' },
			auth: { secret_file: '/etc/loam/auth-secret' },
			mail: {
				transport: 'smtp',
				from: 'Acme Loam <loam@example.com>',
				smtp_url_env: 'LOAM_SMTP_URL',
			},
			oidc: {
				corp: {
					issuer: 'https://login.example.com',
					client_id: 'loam',
					client_secret_file: '/etc/loam/oidc-corp',
				},
			},
			limits: { relay_timeout_ms: 30_000 },
			discovery: { ai_catalog: true },
			backups: { directory: '/mnt/backups', keep: 30 },
		});
		expect(read.ok).toBe(true);
		if (!read.ok) return;
		expect(read.limits.relay_timeout_ms).toBe(30_000);
		expect(read.limits.relay_session_idle_ms).toBe(900_000);
		expect(read.discovery.ai_catalog).toBe(true);
		expect(read.backups).toEqual({ enabled: true, interval_hours: 24, keep: 30 });
	});

	it.each([
		['an unknown key', { ...BASE, origni: 'x' }, 'HOST_CONFIG_INVALID origni'],
		[
			'an unknown key in a table',
			{ ...BASE, tls: { cert_file: 'a', key_file: 'b', chain: 'c' } },
			'HOST_CONFIG_INVALID tls.chain',
		],
		['a wrong type', { ...BASE, data: 7 }, 'HOST_CONFIG_INVALID data'],
		['server_version 2', { ...BASE, server_version: 2 }, 'HOST_CONFIG_INVALID server_version'],
		[
			'no server_version',
			{ origin: BASE.origin, listen: BASE.listen, data: BASE.data },
			'HOST_CONFIG_INVALID server_version',
		],
		['a listen with no port', { ...BASE, listen: '127.0.0.1' }, 'HOST_CONFIG_INVALID listen'],
		['a port past 65535', { ...BASE, listen: '127.0.0.1:70000' }, 'HOST_CONFIG_INVALID listen'],
		[
			'a limit of 0',
			{ ...BASE, limits: { request_body_bytes: 0 } },
			'HOST_CONFIG_INVALID limits.request_body_bytes',
		],
		[
			'a backup interval past a week',
			{ ...BASE, backups: { interval_hours: 169 } },
			'HOST_CONFIG_INVALID backups.interval_hours',
		],
		['no backup kept', { ...BASE, backups: { keep: 0 } }, 'HOST_CONFIG_INVALID backups.keep'],
		[
			'a non-canonical origin',
			{ ...BASE, origin: 'https://Loam.example.com' },
			'HOST_CONFIG_INVALID origin',
		],
		[
			'an origin spelling port 443',
			{ ...BASE, origin: 'https://loam.example.com:443' },
			'HOST_CONFIG_INVALID origin',
		],
	])('P6-E1: refuses %s with HOST_CONFIG_INVALID', (_name, json, expected) => {
		expect(codes(json)).toContain(expected);
	});

	it('P6-E1: names the closest key for an unknown one', () => {
		const read = readServerConfig({ ...BASE, origni: 'x' });
		expect(read.ok).toBe(false);
		if (read.ok) return;
		expect(read.refusals[0]?.suggestion).toContain('Did you mean `origin`?');
	});

	it.each([
		['an http origin', 'http://loam.example.com'],
		['a non-https localhost origin', 'http://localhost:8443'],
		['a path', 'https://loam.example.com/loam'],
		['a trailing slash', 'https://loam.example.com/'],
		['a query', 'https://loam.example.com?x=1'],
		['a fragment', 'https://loam.example.com#top'],
		['userinfo', 'https://user@loam.example.com'],
	])('P6-E1: refuses an origin with %s as HOST_ORIGIN_INSECURE', (_name, origin) => {
		expect(codes({ ...BASE, origin })).toEqual(['HOST_ORIGIN_INSECURE origin']);
	});

	it('P6-E1: takes https://localhost', () => {
		expect(codes({ ...BASE, origin: 'https://localhost:8443' })).toEqual([]);
	});

	it.each([
		['listen', { ...BASE, listen: '0.0.0.0:8443' }, 'HOST_LISTEN_INSECURE listen'],
		['listen on a name', { ...BASE, listen: 'loam.internal:8443' }, 'HOST_LISTEN_INSECURE listen'],
		[
			'sandbox.listen',
			{ ...BASE, sandbox: { origin: 'https://loam-sandbox.example.net', listen: '10.0.0.4:8444' } },
			'HOST_LISTEN_INSECURE sandbox.listen',
		],
	])(
		'P6-E1: refuses a non-loopback %s without [tls] as HOST_LISTEN_INSECURE',
		(_name, json, expected) => {
			expect(codes(json)).toEqual([expected]);
		}
	);

	it('P6-E1: takes any listen with [tls], and a loopback one without', () => {
		const tls = { cert_file: '/c', key_file: '/k' };
		expect(codes({ ...BASE, listen: '0.0.0.0:8443', tls })).toEqual([]);
		for (const listen of ['127.0.0.1:1', '127.8.9.10:443', '[::1]:8443', 'localhost:8443'])
			expect(codes({ ...BASE, listen }), listen).toEqual([]);
	});

	it.each([
		[
			'given both ways',
			{ auth: { secret_file: '/s', secret_env: 'LOAM_AUTH_SECRET' } },
			'HOST_SECRET_UNAVAILABLE auth',
		],
		['given neither way', { auth: {} }, 'HOST_SECRET_UNAVAILABLE auth'],
		[
			"an OIDC client's, given neither way",
			{ oidc: { corp: { issuer: 'https://login.example.com', client_id: 'loam' } } },
			'HOST_SECRET_UNAVAILABLE oidc.corp',
		],
		[
			'the SMTP URL, given both ways',
			{
				mail: { transport: 'smtp', from: 'a@example.com', smtp_url_env: 'U', smtp_url_file: '/u' },
			},
			'HOST_SECRET_UNAVAILABLE mail',
		],
		[
			'the SMTP URL, given neither way',
			{ mail: { transport: 'smtp', from: 'a@example.com' } },
			'HOST_SECRET_UNAVAILABLE mail',
		],
	])('P6-E1: refuses a secret %s as HOST_SECRET_UNAVAILABLE', (_name, extra, expected) => {
		expect(codes({ ...BASE, ...extra })).toContain(expected);
	});

	describe('P5-C4: `[copilot.<id>]` and the copilot limits (phase 5 specification, 10.2.2)', () => {
		it('reads a key file, a key variable and an endpoint, with the copilot limits defaulted', () => {
			const read = readServerConfig({
				...BASE,
				copilot: {
					claude: { key_file: '/etc/loam/claude.key' },
					gpt: { key_env: 'LOAM_OPENAI_KEY' },
					local: { endpoint: 'http://127.0.0.1:11434/v1' },
				},
			});
			expect(read.ok).toBe(true);
			if (!read.ok) return;
			expect(read.limits).toMatchObject({
				copilot_body_bytes: 1_048_576,
				copilot_stream_bytes: 16_777_216,
				copilot_stream_ms: 300_000,
				copilot_concurrency_per_person: 4,
				copilot_requests_per_minute: 60,
			});
		});

		it('refuses a key given both ways as HOST_SECRET_UNAVAILABLE', () => {
			expect(
				codes({ ...BASE, copilot: { claude: { key_file: '/k', key_env: 'LOAM_CLAUDE_KEY' } } })
			).toEqual(['HOST_SECRET_UNAVAILABLE copilot.claude']);
		});

		it('refuses an id out of pattern, an unknown key, and more than 16 tables, by the schema', () => {
			for (const copilot of [
				{ Claude: { key_env: 'K' } },
				{ '1claude': { key_env: 'K' } },
				{ ['a'.repeat(33)]: { key_env: 'K' } },
				{ claude: { key: 'sk-ant-the-key-itself' } },
				{ claude: { key_env: 'not a name' } },
				Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`p${index}`, {}])),
			]) {
				const found = codes({ ...BASE, copilot });
				expect(found.length, JSON.stringify(copilot)).toBeGreaterThan(0);
				expect(found.every((code) => code.startsWith('HOST_CONFIG_INVALID copilot'))).toBe(true);
			}
		});

		it.each([
			['copilot_body_bytes', 65_535, 4_194_305],
			['copilot_stream_bytes', 65_535, 16_777_217],
			['copilot_stream_ms', 4_999, 600_001],
			['copilot_concurrency_per_person', 0, 17],
			['copilot_requests_per_minute', 0, 601],
		])('holds `%s` to its bounds', (key, below, above) => {
			for (const value of [below, above, 1.5])
				expect(codes({ ...BASE, limits: { [key]: value } }), String(value)).toEqual([
					`HOST_CONFIG_INVALID limits.${key}`,
				]);
			expect(codes({ ...BASE, limits: { [key]: below + 1 } })).toEqual([]);
			expect(codes({ ...BASE, limits: { [key]: above - 1 } })).toEqual([]);
		});
	});

	it('P6-E1: reads `[mcp] client_origins`, `https:` anywhere and `http:` on a loopback host', () => {
		const client_origins = [
			'https://client.example.net',
			'https://inspector.example.org:8080',
			'http://localhost:6274',
			'http://127.0.0.1:6274',
			'http://[::1]:6274',
		];
		const read = readServerConfig({ ...BASE, mcp: { client_origins } });
		expect(read.ok && read.server.mcp?.client_origins).toEqual(client_origins);
		expect(codes({ ...BASE, mcp: {} })).toEqual([]);
	});

	it.each([
		['http: off a loopback host', 'http://client.example.net'],
		['with a path', 'https://client.example.net/app'],
		['with a bare slash', 'https://client.example.net/'],
		['loopback with a path', 'http://localhost:6274/'],
		['not canonical', 'https://Client.example.net'],
		['a wildcard', '*'],
		['the null origin', 'null'],
		["the server's own", 'https://loam.example.com'],
		["the sandbox's", 'https://loam-sandbox.example.net'],
	])('P6-E1: refuses a client origin %s as HOST_CONFIG_INVALID', (_name, origin) => {
		expect(
			codes({
				...BASE,
				sandbox: { origin: 'https://loam-sandbox.example.net' },
				mcp: { client_origins: ['https://ok.example.net', origin] },
			})
		).toEqual(['HOST_CONFIG_INVALID mcp.client_origins[1]']);
	});

	it("P6-E1: refuses the server's own host and port over http: on a loopback deployment", () => {
		const local = { ...BASE, origin: 'https://localhost:8443' };
		expect(codes({ ...local, mcp: { client_origins: ['http://localhost:8443'] } })).toEqual([
			'HOST_CONFIG_INVALID mcp.client_origins[0]',
		]);
		expect(codes({ ...local, mcp: { client_origins: ['http://localhost:6274'] } })).toEqual([]);
	});

	it('P6-E1: refuses a repeated client origin, more than 16, and an unknown key under [mcp]', () => {
		const many = Array.from({ length: 17 }, (_, n) => `https://c${n}.example.net`);
		for (const [mcp, key] of [
			[
				{ client_origins: ['https://a.example.net', 'https://a.example.net'] },
				'mcp.client_origins',
			],
			[{ client_origins: many }, 'mcp.client_origins'],
			[{ client_origins: [] as string[], origins: [] }, 'mcp.origins'],
		] as const)
			expect(codes({ ...BASE, mcp }), JSON.stringify(mcp)).toEqual([`HOST_CONFIG_INVALID ${key}`]);
	});

	it('#5592: reads `[avatar] blocked_prefixes`, IPv6 CIDR prefixes, and adds nothing when it is absent', () => {
		const blocked_prefixes = [
			'2607:f8b0:4005:80b::/96',
			'2607:F8B0:4005:80C::/64',
			'2607:f8b0:4005:80d::10.0.0.0/120',
			'2607:f8b0:4005:80e::1/128',
			'::/0',
		];
		const read = readServerConfig({ ...BASE, avatar: { blocked_prefixes } });
		expect(read.ok && read.server.avatar?.blocked_prefixes).toEqual(blocked_prefixes);
		expect(codes({ ...BASE, avatar: {} })).toEqual([]);
		expect(codes({ ...BASE, avatar: { blocked_prefixes: [] } })).toEqual([]);
		const absent = readServerConfig(BASE);
		expect(absent.ok && 'avatar' in absent.server).toBe(false);
	});

	it.each([
		['text', 'not-a-cidr'],
		['no length', '2607:f8b0:4005:80b::'],
		['an empty length', '2607:f8b0:4005:80b::/'],
		['a length past 128', '2607:f8b0:4005:80b::/129'],
		['a signed length', '2607:f8b0:4005:80b::/-1'],
		['two lengths', '2607:f8b0:4005:80b::/64/64'],
		['an IPv4 prefix', '10.0.0.0/8'],
		['a zone id', 'fe80::1%eth0/64'],
		['brackets', '[2607:f8b0:4005:80b::]/64'],
		['a space', ' 2607:f8b0:4005:80b::/64'],
		['a line break', '2607:f8b0:4005:80b::/64\n'],
		['a group too long', '2607:f8b0:40050:80b::/64'],
		['two compressions', '2607::f8b0::/64'],
		['a malformed dotted tail', '2607:f8b0:4005:80b::10.0.0/120'],
	])('#5592: refuses a blocked prefix that is %s, never quoting it', (_name, prefix) => {
		const read = readServerConfig({
			...BASE,
			avatar: { blocked_prefixes: ['2607:f8b0:4005:80c::/96', prefix] },
		});
		expect(read.ok ? [] : read.refusals).toMatchObject([
			{ code: 'HOST_CONFIG_INVALID', key: 'avatar.blocked_prefixes[1]' },
		]);
		if (!read.ok) expect(read.refusals[0]?.message).not.toContain(prefix);
	});

	it('#5592: refuses a wrong type, an empty or repeated prefix, more than 16, and an unknown key under [avatar]', () => {
		const one = '2607:f8b0:4005:80b::/96';
		const many = Array.from({ length: 17 }, (_, n) => `2607:f8b0:4005:${n + 1}::/96`);
		for (const [avatar, key] of [
			[{ blocked_prefixes: one }, 'avatar.blocked_prefixes'],
			[{ blocked_prefixes: [64] }, 'avatar.blocked_prefixes[0]'],
			[{ blocked_prefixes: [''] }, 'avatar.blocked_prefixes[0]'],
			[{ blocked_prefixes: [one, one] }, 'avatar.blocked_prefixes'],
			[{ blocked_prefixes: many }, 'avatar.blocked_prefixes'],
			[{ blockedPrefixes: [one] }, 'avatar.blockedPrefixes'],
		] as const)
			expect(codes({ ...BASE, avatar }), JSON.stringify(avatar)).toEqual([
				`HOST_CONFIG_INVALID ${key}`,
			]);
		expect(codes({ ...BASE, avatar: { blocked_prefixes: many.slice(1) } })).toEqual([]);
	});

	it.each([
		['http:', 'http://loam-sandbox.example.net'],
		['with a path', 'https://loam-sandbox.example.net/sandbox'],
	])('P6-E1: refuses a sandbox origin %s as HOST_SANDBOX_INVALID', (_name, origin) => {
		expect(codes({ ...BASE, sandbox: { origin } })).toEqual([
			'HOST_SANDBOX_INVALID sandbox.origin',
		]);
	});

	it.each([
		['another port on the same host', 'https://loam.example.com', 'https://loam.example.com:8444'],
		[
			'a subdomain of the same registrable domain',
			'https://loam.example.com',
			'https://sandbox.example.com',
		],
		[
			'the same registrable domain under a two-label suffix',
			'https://loam.acme.co.uk',
			'https://views.acme.co.uk',
		],
		['localhost on another port', 'https://localhost:8443', 'https://localhost:8444'],
		['the same IP address', 'https://127.0.0.1:8443', 'https://127.0.0.1:8444'],
	])(
		'P6-E1: refuses a same-site sandbox, %s, as HOST_SANDBOX_INVALID',
		(_name, origin, sandbox) => {
			expect(codes({ ...BASE, origin, sandbox: { origin: sandbox } })).toEqual([
				'HOST_SANDBOX_INVALID sandbox.origin',
			]);
		}
	);

	it.each([
		['another registrable domain', 'https://loam.example.com', 'https://loam-sandbox.example.net'],
		["the development profile's", 'https://localhost:8443', 'https://127.0.0.1:8444'],
		['two private-suffix registrations', 'https://acme.github.io', 'https://acme-views.github.io'],
		[
			'two registrable domains under a two-label suffix',
			'https://acme.co.uk',
			'https://acme-views.co.uk',
		],
	])('P6-E1: takes a cross-site sandbox, %s', (_name, origin, sandbox) => {
		expect(codes({ ...BASE, origin, sandbox: { origin: sandbox } })).toEqual([]);
	});

	it('P6-E1: refuses a mail sink on any origin but localhost as HOST_MAIL_SINK_EXPOSED', () => {
		expect(codes({ ...BASE, mail: { transport: 'sink' } })).toEqual([
			'HOST_MAIL_SINK_EXPOSED mail.transport',
		]);
		expect(
			codes({ ...BASE, origin: 'https://127.0.0.1:8443', mail: { transport: 'sink' } })
		).toEqual(['HOST_MAIL_SINK_EXPOSED mail.transport']);
		expect(
			codes({ ...BASE, origin: 'https://localhost:8443', mail: { transport: 'sink' } })
		).toEqual([]);
	});

	it('P6-E1: refuses SMTP keys on a sink, and an SMTP transport with no sender', () => {
		expect(
			codes({
				...BASE,
				origin: 'https://localhost:8443',
				mail: { transport: 'sink', smtp_url_env: 'U' },
			})
		).toEqual(['HOST_CONFIG_INVALID mail']);
		expect(codes({ ...BASE, mail: { transport: 'smtp', smtp_url_env: 'U' } })).toEqual([
			'HOST_CONFIG_INVALID mail.from',
		]);
	});
});

describe('the helpers of 3.2', () => {
	it('reads loopback hosts', () => {
		for (const host of ['localhost', '127.0.0.1', '127.255.0.9', '[::1]', '::1', 'LOCALHOST'])
			expect(isLoopbackHost(host), host).toBe(true);
		for (const host of ['0.0.0.0', '10.0.0.1', 'loam.example.com', '[::]', '128.0.0.1'])
			expect(isLoopbackHost(host), host).toBe(false);
	});

	it('reads a site as its registrable domain, or the host itself', () => {
		expect(siteOf('loam.example.com')).toBe('example.com');
		expect(siteOf('Views.Acme.co.uk.')).toBe('acme.co.uk');
		expect(siteOf('acme.github.io')).toBe('acme.github.io');
		expect(siteOf('localhost')).toBe('localhost');
		expect(siteOf('127.0.0.1')).toBe('127.0.0.1');
		expect(siteOf('[::1]')).toBe('[::1]');
		expect(siteOf('github.io')).toBe('github.io');
	});
});

describe("the reader's admitted keys", () => {
	it("equal server.v1.json's properties, table by table", () => {
		const schema = readSchema('server') as unknown as {
			properties: Record<
				string,
				{
					properties?: Record<string, unknown>;
					additionalProperties?: { properties?: Record<string, unknown> };
				}
			>;
		};
		const fromSchema: Record<string, string[]> = { '': Object.keys(schema.properties) };
		for (const [name, table] of Object.entries(schema.properties)) {
			if (table.properties) fromSchema[`/${name}`] = Object.keys(table.properties);
			else if (table.additionalProperties?.properties)
				fromSchema[`/${name}/*`] = Object.keys(table.additionalProperties.properties);
		}
		expect(
			Object.fromEntries(
				Object.entries(SERVER_ADMITTED_KEYS_V1).map(([key, names]) => [key, [...names].sort()])
			)
		).toEqual(
			Object.fromEntries(Object.entries(fromSchema).map(([key, names]) => [key, [...names].sort()]))
		);
	});
});
