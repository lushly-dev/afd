/**
 * P5-C4's seam half (phase 5 specification, 10.2.1; T37): `LoamHostConfig.modules` on the real host in this process,
 * over TLS, with real sessions from the provider it mounts. A probe module mounted at `<base>api/probe/*` is handed its
 * subpath on the raw path, its answers carry `no-store`, the inert policy and `nosniff` whatever it sets, and no CORS
 * header; dot segments and encoded separators are 404 before it runs; `sessionPrincipal` refuses as `api/kernel/call`
 * does and mints a principal only this host's `callAs` accepts, a structural copy refused; `callAs` runs only what
 * `api/kernel/call` serves, journaled as the person; `close()` closes the module first. Names out of pattern, reserved
 * (`kernel`, `health`, `copilot`, `identity.path`'s segment) or twice are `HOST_MODULE_RESERVED` before anything opens,
 * and `api/copilot/*` is 404 when the deployment has no `[copilot]`.
 */

import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import {
	AUTOMATION_SERVER_COMMANDS,
	TEAM_SERVER_COMMANDS,
} from '@lushly-dev/loam-kernel/trust-records';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap, withBootstrapProvider } from './bootstrap.js';
import { type DevProfile, runDev } from './dev.js';
import { INERT_POLICY } from './headers.js';
import { HOSTED_MCP_COMMANDS, KERNEL_JOURNAL } from './mcp.js';
import {
	type HostServices,
	type ModulePrincipal,
	moduleFindings,
	SESSION_REFUSALS,
	splitModulePath,
} from './module.js';
import { deploymentFile, fixtureDist, raw } from './test-support.js';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const PROVIDER = `[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\nmethods = ["passkey", "password"]\n\n[site]\nbase_path = "${BASE}"\n\n`;

/** What the probe module shares with this suite, in this process. */
interface ProbeState {
	services?: HostServices;
	kept?: ModulePrincipal;
	closed: number;
	registered: number;
}
const PROBE_KEY = '__loamProbeModule';
const state = (): ProbeState => (globalThis as Record<string, unknown>)[PROBE_KEY] as ProbeState;

/**
 * The probe's source: its routes echo the raw subpath, try to set the held and CORS headers every way Node allows, run
 * `sessionPrincipal` and `callAs`, forge a principal, and throw.
 */
const PROBE = `
const state = (globalThis.${PROBE_KEY} ??= { closed: 0, registered: 0 });
const json = (out, status, body) => {
	out.setHeader('content-type', 'application/json');
	out.end(JSON.stringify(body));
	return out;
};
async function body(incoming) {
	const chunks = [];
	for await (const chunk of incoming) chunks.push(chunk);
	return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
export default {
	name: 'probe',
	register(services) {
		state.services = services;
		state.registered += 1;
		return async (incoming, outgoing, subpath) => {
			if (subpath === '/throws') throw new Error('the probe failed');
			if (subpath.startsWith('/echo')) {
				outgoing.setHeader('cache-control', 'public, max-age=60');
				outgoing.setHeader('Access-Control-Allow-Origin', '*');
				outgoing.appendHeader('access-control-allow-credentials', 'true');
				outgoing.setHeader('x-probe', 'kept');
				outgoing.removeHeader('Cache-Control');
				outgoing.removeHeader('content-security-policy');
				outgoing.removeHeader('X-Content-Type-Options');
				outgoing.setHeaders(new Map([['cache-control', 'public'], ['access-control-allow-methods', 'POST']]));
				outgoing.writeHead(200, {
					'content-type': 'application/json',
					'Content-Security-Policy': "default-src *",
					'x-content-type-options': 'off',
					'access-control-expose-headers': 'x-probe',
				});
				return outgoing.end(JSON.stringify({ subpath, url: incoming.url, method: incoming.method }));
			}
			if (subpath === '/flat') {
				outgoing.writeHead(200, ['content-type', 'text/plain', 'Access-Control-Allow-Origin', '*', 'cache-control', 'public']);
				return outgoing.end('flat');
			}
			const read = await services.sessionPrincipal(incoming);
			if (!read.ok) {
				outgoing.statusCode = 418;
				return json(outgoing, 418, { reason: read.reason });
			}
			const principal = read.principal;
			const request = await body(incoming);
			if (subpath === '/keep') {
				state.kept = principal;
				return json(outgoing, 200, { kept: true });
			}
			if (subpath === '/mutate') {
				const input = { name: 'Checked name' };
				const call = services.callAs(principal, 'project-create', input, { workspace: services.workspace });
				input.name = 'Mutated name';
				return json(outgoing, 200, await call);
			}
			if (subpath === '/whoami')
				return json(outgoing, 200, { person: principal.person, role: principal.role, frozen: Object.isFrozen(principal), keys: Object.keys(principal) });
			if (subpath === '/call') {
				const answer = await services.callAs(principal, request.command, request.input, request.scope);
				return json(outgoing, 200, answer);
			}
			if (subpath === '/forged') {
				const copy = { ...principal, role: 'owner' };
				const results = [];
				for (const forged of [copy, Object.create(principal), { person: principal.person, role: 'owner', digest: '' }]) {
					try {
						await services.callAs(forged, 'project-create', { name: 'Forged' }, { workspace: services.workspace });
						results.push('ran');
					} catch (cause) {
						results.push(cause.code ?? 'threw');
					}
				}
				return json(outgoing, 200, { results });
			}
			outgoing.statusCode = 404;
			outgoing.end();
		};
	},
	async close() {
		state.closed += 1;
	},
};
`;

let profile: DevProfile;
let suiteRoot: string;
let probeFile: string;
let owner: string;
let member: string;
let ids: Record<string, string>;

const request = (
	path: string,
	options: { method?: string; headers?: Record<string, string>; body?: string } = {}
) => {
	const url = new URL(profile.origin);
	return raw(Number(url.port), path, {
		tls: true,
		host: url.host,
		method: options.method ?? 'POST',
		headers: {
			...options.headers,
			...(options.body !== undefined
				? { 'content-length': String(Buffer.byteLength(options.body)) }
				: {}),
		},
		...(options.body !== undefined ? { body: options.body } : {}),
	});
};

async function cookieFor(email: string): Promise<string> {
	const answer = await request(`${BASE}api/auth/sign-in/email`, {
		headers: { origin: profile.origin, 'content-type': 'application/json' },
		body: JSON.stringify({ email, password: PASSWORD }),
	});
	expect(answer.status).toBe(200);
	return [answer.headers['set-cookie'] ?? []]
		.flat()
		.map((cookie) => cookie.split(';')[0])
		.join('; ');
}

/** A same-origin JSON call to the probe as `cookie`'s person, or as `person` when named. */
const probe = (
	subpath: string,
	cookie: string | undefined,
	body: unknown = {},
	extra: { person?: string | null; headers?: Record<string, string> } = {}
) => {
	const person =
		extra.person === null
			? undefined
			: (extra.person ?? (cookie === owner ? ids['olu@acme.example'] : ids['bea@acme.example']));
	return request(`${BASE}api/probe${subpath}`, {
		headers: {
			origin: profile.origin,
			'content-type': 'application/json',
			...(cookie ? { cookie } : {}),
			...(person ? { 'loam-person': person } : {}),
			...extra.headers,
		},
		body: JSON.stringify(body),
	});
};

beforeAll(async () => {
	suiteRoot = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-module-')));
	if (process.platform === 'win32') restrictAcls([suiteRoot]);
	probeFile = join(suiteRoot, 'probe.mjs');
	await writeFile(probeFile, PROBE);
	const deployment = await deploymentFile(suiteRoot, PROVIDER);
	const dist = await fixtureDist(suiteRoot);
	const report = await runBootstrap({
		form: 'dev',
		deployment,
		slug: 'acme',
		name: 'Acme',
		ownerEmail: 'first@acme.example',
	});
	await withBootstrapProvider({ form: 'dev', deployment }, async ({ provider }) => {
		ids = await seedTestPeople(provider.auth, report.organization.id, [
			{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
			{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: PASSWORD },
		]);
	});
	profile = await runDev({
		deployment,
		dist,
		rateLimit: TEST_RATE_LIMIT,
		modules: [probeFile],
	});
	owner = await cookieFor('olu@acme.example');
	member = await cookieFor('bea@acme.example');
}, 120_000);
afterAll(async () => {
	await profile?.host.close();
	if (suiteRoot) await rm(suiteRoot, { recursive: true, force: true });
});

describe('P5-C4: the HostModule seam on the real host (10.2.1, T37)', () => {
	it('P5-C4: registers once with services naming the origin, base, workspace and limits, never the kernel', () => {
		const { services, registered } = state();
		expect(registered).toBe(1);
		expect(services?.origin).toBe(profile.origin);
		expect(services?.base).toBe(BASE);
		expect(services?.workspace).toBe('acme');
		expect(services?.limits.request_body_bytes).toBe(1_048_576);
		expect(services?.limits.copilot_requests_per_minute).toBe(60);
		expect(Object.isFrozen(services)).toBe(true);
		expect(Object.keys(services ?? {}).sort()).toEqual(
			['base', 'callAs', 'limits', 'origin', 'sessionPrincipal', 'workspace'].sort()
		);
	});

	it('P5-C4: hands the module its raw subpath, and holds no-store, the inert policy and nosniff, with no CORS header', async () => {
		for (const [path, subpath] of [
			['api/probe/echo', '/echo'],
			['api/probe/echo/deeper?x=1', '/echo/deeper'],
		] as const) {
			const answer = await request(`${BASE}${path}`, { method: 'GET' });
			expect(answer.status, path).toBe(200);
			expect(JSON.parse(answer.body)).toMatchObject({ subpath, method: 'GET' });
			expect(answer.headers['cache-control']).toBe('no-store');
			expect(answer.headers['content-security-policy']).toBe(INERT_POLICY);
			expect(answer.headers['x-content-type-options']).toBe('nosniff');
			expect(answer.headers['x-probe']).toBe('kept');
			expect(
				Object.keys(answer.headers).filter((name) => name.startsWith('access-control-'))
			).toEqual([]);
		}
		const flat = await request(`${BASE}api/probe/flat`, { method: 'GET' });
		expect(flat.status).toBe(200);
		expect(flat.headers['cache-control']).toBe('no-store');
		expect(flat.headers['access-control-allow-origin']).toBeUndefined();
	});

	it('P5-C4: answers a dot segment or an encoded separator 404 no-store before the module runs', async () => {
		for (const path of [
			'api/probe/../kernel/call',
			'api/probe/./echo',
			'api/probe/%2e%2e/echo',
			'api/probe%2fecho',
			'api/probe/%2Fecho',
			'api/probe/%5cecho',
			'api/probe/echo%00',
		]) {
			const answer = await request(`${BASE}${path}`, {
				method: 'GET',
				headers: { accept: 'text/html' },
			});
			expect(answer.status, path).toBe(404);
			expect(answer.headers['cache-control'], path).toBe('no-store');
		}
	});

	it('P5-C4: answers 500 when the module throws before it writes, and stays up', async () => {
		const answer = await request(`${BASE}api/probe/throws`, { method: 'GET' });
		expect(answer.status).toBe(500);
		expect(answer.headers['cache-control']).toBe('no-store');
		expect((await request(`${BASE}api/probe/echo`, { method: 'GET' })).status).toBe(200);
	});

	it('P5-C4: `api/copilot/*` is 404 no-store when the deployment has no `[copilot]`, never the shell page', async () => {
		for (const path of ['api/copilot', 'api/copilot/', 'api/copilot/model', 'api/copilot/call']) {
			for (const method of ['GET', 'POST']) {
				const answer = await request(`${BASE}${path}`, {
					method,
					headers: { accept: 'text/html' },
				});
				expect(answer.status, `${method} ${path}`).toBe(404);
				expect(answer.headers['cache-control']).toBe('no-store');
				expect(answer.body).not.toContain('<html');
			}
		}
	});

	it('P5-C4: `sessionPrincipal` refuses as `api/kernel/call` does, reading nothing past a refusal', async () => {
		const reasonOf = async (answer: { status: number; body: string }) =>
			answer.status === 418
				? (JSON.parse(answer.body) as { reason: string }).reason
				: answer.status;
		expect(
			await reasonOf(
				await probe('/whoami', owner, {}, { headers: { origin: 'https://evil.example' } })
			)
		).toBe('not_same_origin');
		expect(
			await reasonOf(
				await probe('/whoami', owner, {}, { headers: { 'sec-fetch-site': 'cross-site' } })
			)
		).toBe('not_same_origin');
		expect(await reasonOf(await probe('/whoami', undefined, {}, { person: 'nobody' }))).toBe(
			'none'
		);
		expect(await reasonOf(await probe('/whoami', owner, {}, { person: null }))).toBe(
			'person_missing'
		);
		expect(
			await reasonOf(
				await probe('/whoami', owner, {}, { person: ids['bea@acme.example'] as string })
			)
		).toBe('session_changed');
		const get = await request(`${BASE}api/probe/whoami`, {
			method: 'GET',
			headers: { origin: profile.origin, cookie: owner },
		});
		expect(await reasonOf(get)).toBe('not_same_origin');
	});

	it('P5-C4: mints a frozen principal with the live role, and no brand a module could copy', async () => {
		const ownerAnswer = await probe('/whoami', owner);
		expect(ownerAnswer.status).toBe(200);
		expect(JSON.parse(ownerAnswer.body)).toEqual({
			person: ids['olu@acme.example'],
			role: 'owner',
			frozen: true,
			keys: ['person', 'role', 'digest', 'label'],
		});
		expect(JSON.parse((await probe('/whoami', member)).body)).toMatchObject({ role: 'member' });
	});

	it('P5-C4: `callAs` refuses a structural copy or any object this host did not mint, running nothing', async () => {
		const answer = await probe('/forged', member);
		expect(answer.status).toBe(200);
		expect(JSON.parse(answer.body)).toEqual({
			results: ['UNAUTHORIZED', 'UNAUTHORIZED', 'UNAUTHORIZED'],
		});
		const journal = await import('node:fs/promises').then(({ readFile }) =>
			readFile(join(profile.data, KERNEL_JOURNAL), 'utf8').catch(() => '')
		);
		expect(journal).not.toContain('Forged');
	});

	it("P5-C4: `callAs` runs a served command as the person, journaled as them, with the snapshot's digest", async () => {
		const answer = await probe('/call', owner, {
			command: 'project-create',
			input: { name: 'From a module' },
			scope: { workspace: 'acme' },
		});
		expect(answer.status).toBe(200);
		const { result, generation } = JSON.parse(answer.body) as {
			result: { success: boolean; metadata?: Record<string, unknown> };
			generation: string;
		};
		expect(result.success).toBe(true);
		expect(result.metadata?.['dev.loam/seq']).toBeUndefined();
		expect(generation).toMatch(/.+/);
		const { readFile } = await import('node:fs/promises');
		const lines = (await readFile(join(profile.data, KERNEL_JOURNAL), 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const created = lines.find(
			(entry) =>
				entry.command === 'project-create' && JSON.stringify(entry).includes('From a module')
		);
		expect(created).toBeDefined();
		expect(JSON.stringify(created)).toContain(ids['olu@acme.example'] as string);
		expect(JSON.stringify(created)).toContain('"palette"');
	});

	it('P5-C4: `callAs` refuses an unserved command or another workspace as a result, before any principal', async () => {
		const unserved = await probe('/call', owner, {
			command: 'app-list',
			input: {},
			scope: { workspace: 'acme' },
		});
		expect(JSON.parse(unserved.body).result.error.code).toBe('SERVER_COMMAND_NOT_SERVED');
		const migrate = await probe('/call', owner, {
			command: 'setting-set',
			input: { key: 'loam.theme', value: 'dark' },
			scope: { workspace: 'acme' },
		});
		expect(JSON.parse(migrate.body).result.error.code).toBe('SERVER_COMMAND_NOT_SERVED');
		const foreign = await probe('/call', owner, {
			command: 'project-create',
			input: { name: 'Elsewhere' },
			scope: { workspace: 'other' },
		});
		expect(JSON.parse(foreign.body).result.error.code).toBe('REQUEST_INVALID');
	});

	it("P7-B2: `callAs` refuses each of phase 7's team server commands for a signed-in owner", async () => {
		const target = { artifact: 'art_groceriesaaaaaaaaaaa', version: 1 };
		const inputs: Record<string, unknown> = {
			'app-version-offer': { ...target, files: {}, changelog: 'x' },
			'app-version-files': target,
			'app-publish-approve': target,
			'app-publish-decline': { ...target, reason: 'No' },
			'app-publish-withdraw': target,
			'app-revoke': { ...target, reason: 'No' },
		};
		expect(Object.keys(inputs).sort()).toEqual([...TEAM_SERVER_COMMANDS].sort());
		// No connected agent reaches one either: none is served over MCP (10.3).
		for (const command of [...TEAM_SERVER_COMMANDS, 'app-publish-team'])
			expect(HOSTED_MCP_COMMANDS, command).not.toContain(command);
		for (const [command, input] of Object.entries(inputs)) {
			const refused = await probe('/call', owner, { command, input, scope: { workspace: 'acme' } });
			expect(JSON.parse(refused.body).result.error.code, command).toBe('SERVER_COMMAND_NOT_SERVED');
		}
	});

	it("P7-C2: `callAs` refuses each of phase 7's automation server commands for a signed-in owner", async () => {
		// An automation acts for its owner after the session ends (13.2): a module never makes, reads or runs one for a
		// person, nor writes their events, and no connected agent reaches the four internal ones over MCP.
		for (const command of AUTOMATION_SERVER_COMMANDS) {
			const refused = await probe('/call', owner, {
				command,
				input: {},
				scope: { workspace: 'acme' },
			});
			expect(JSON.parse(refused.body).result.error.code, command).toBe('SERVER_COMMAND_NOT_SERVED');
		}
		for (const command of [
			'app-event-append',
			'automation-claim',
			'automation-settle',
			'automation-run-list',
		])
			expect(HOSTED_MCP_COMMANDS, command).not.toContain(command);
	});

	it("P5-C4: a member's refusal comes back as the server's own: `workspace-app-set` needs an owner", async () => {
		const answer = await probe('/call', member, {
			command: 'workspace-app-set',
			input: { instance: 'hello', enabled: false },
			scope: { workspace: 'acme' },
		});
		expect(answer.status).toBe(200);
		expect(JSON.parse(answer.body).result.success).toBe(false);
	});
});

describe('P5-C4: a principal is only as good as its session and the person’s standing (10.2.1, T36)', () => {
	const call = (
		principal: ModulePrincipal,
		command: string,
		input: unknown,
		scope: unknown = { workspace: 'acme' }
	) =>
		(state().services as HostServices).callAs(
			principal,
			command,
			input,
			scope as { workspace: string }
		);
	const keep = async (cookie: string, person = ids['olu@acme.example'] as string) => {
		expect((await probe('/keep', cookie, {}, { person })).status).toBe(200);
		return state().kept as ModulePrincipal;
	};

	it('P5-C4: `callAs` dispatches its own copy of the input: a change after the call never reaches the kernel', async () => {
		const answer = await probe('/mutate', owner);
		expect(JSON.parse(answer.body).result.success).toBe(true);
		const { readFile } = await import('node:fs/promises');
		const journal = await readFile(join(profile.data, KERNEL_JOURNAL), 'utf8');
		expect(journal).toContain('Checked name');
		expect(journal).not.toContain('Mutated name');
	});

	it("P5-C4: `callAs` holds the scope to `api/kernel/call`'s rule", async () => {
		const principal = await keep(owner);
		for (const scope of [
			{ workspace: 'acme', project: '' },
			{ workspace: 'acme', project: 7 },
			{ workspace: 'acme', extra: true },
			'acme',
			null,
		])
			expect(
				(await call(principal, 'project-create', { name: 'Scoped' }, scope)).result.error?.code,
				JSON.stringify(scope)
			).toBe('REQUEST_INVALID');
	});

	it('P5-C4: a principal from another host is refused, however genuine', async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-module-other-')));
		try {
			if (process.platform === 'win32') restrictAcls([root]);
			const other = join(root, 'other.mjs');
			await writeFile(
				other,
				"export default { name: 'other', register(services) { globalThis.__loamOtherServices = services; return (_i, o) => { o.statusCode = 404; o.end(); }; } };\n"
			);
			const running = await runDev({
				deployment: await deploymentFile(root, PROVIDER),
				dist: await fixtureDist(root),
				modules: [other],
			});
			try {
				const principal = await keep(owner);
				const services = (globalThis as Record<string, unknown>)
					.__loamOtherServices as HostServices;
				await expect(
					services.callAs(principal, 'project-create', { name: 'Elsewhere' }, { workspace: 'acme' })
				).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
			} finally {
				await running.host.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("P5-C4: a kept principal runs with the person's role now: an owner made a member is refused an owner's write", async () => {
		const cookie = await cookieFor('olu@acme.example');
		const principal = await keep(cookie);
		const auth = new DatabaseSync(join(profile.data, 'auth.sqlite'));
		const person = ids['olu@acme.example'] as string;
		try {
			auth.prepare("UPDATE member SET role = 'member' WHERE userId = ?").run(person);
			const demoted = await call(principal, 'workspace-app-set', {
				instance: 'hello',
				enabled: false,
			});
			expect(demoted.result.success).toBe(false);
		} finally {
			auth.prepare("UPDATE member SET role = 'owner' WHERE userId = ?").run(person);
			auth.close();
		}
	});

	it('P5-C4: a kept principal runs nothing once its session ends', async () => {
		const cookie = await cookieFor('olu@acme.example');
		const principal = await keep(cookie);
		expect(
			(await call(principal, 'project-create', { name: 'Before sign-out' })).result.success
		).toBe(true);
		const out = await request(`${BASE}api/auth/sign-out`, {
			headers: { origin: profile.origin, 'content-type': 'application/json', cookie },
			body: '{}',
		});
		expect(out.status).toBe(200);
		const after = await call(principal, 'project-create', { name: 'After sign-out' });
		expect(after.result.success).toBe(false);
		expect(after.result.error?.code).toBe('UNAUTHORIZED');
		const { readFile } = await import('node:fs/promises');
		expect(await readFile(join(profile.data, KERNEL_JOURNAL), 'utf8')).not.toContain(
			'After sign-out'
		);
	});

	it('P5-C4: each session refusal a module answers carries a suggestion', () => {
		for (const refusal of Object.values(SESSION_REFUSALS)) expect(refusal.suggestion).toMatch(/.+/);
	});
});

describe('P5-C4: module names (10.2.1, T37)', () => {
	it('P5-C4: refuses names out of pattern, reserved, the identity path segment, or twice, as HOST_MODULE_RESERVED', () => {
		const found = (names: unknown[], path?: string) =>
			moduleFindings(names, path).map(({ code, key }) => `${code} ${key}`);
		expect(found(['probe', 'test-client', 'a1'], 'api/auth')).toEqual([]);
		for (const name of [
			'',
			'Probe',
			'1probe',
			'-probe',
			'pro/be',
			'pro.be',
			'a'.repeat(33),
			7,
			undefined,
		])
			expect(found([name]), String(name)).toEqual(['HOST_MODULE_RESERVED modules[0].name']);
		for (const name of ['kernel', 'health', 'copilot'])
			expect(found([name]), name).toEqual(['HOST_MODULE_RESERVED modules[0].name']);
		expect(found(['auth'], 'api/auth')).toEqual(['HOST_MODULE_RESERVED modules[0].name']);
		expect(found(['identity'], 'api/identity/v1')).toEqual([
			'HOST_MODULE_RESERVED modules[0].name',
		]);
		expect(found(['identity'], 'API/Identity')).toEqual(['HOST_MODULE_RESERVED modules[0].name']);
		expect(found(['auth'], 'auth/v1')).toEqual([]);
		expect(found(['probe', 'probe'])).toEqual(['HOST_MODULE_RESERVED modules[1].name']);
	});

	it('P5-C4: `createLoamHost` refuses a reserved name before it takes the lock or opens anything', async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-module-reserved-')));
		try {
			if (process.platform === 'win32') restrictAcls([root]);
			const deployment = await deploymentFile(root, PROVIDER);
			const dist = await fixtureDist(root);
			for (const name of ['copilot', 'kernel', 'auth']) {
				const file = join(root, `${name}.mjs`);
				await writeFile(file, `export default { name: '${name}', register: () => () => {} };\n`);
				await expect(runDev({ deployment, dist, modules: [file] }), name).rejects.toMatchObject({
					code: 'HOST_MODULE_RESERVED',
				});
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it('splits `api/<name><subpath>` at its first segment', () => {
		expect(splitModulePath('api/probe')).toEqual({ name: 'probe', subpath: '' });
		expect(splitModulePath('api/probe/')).toEqual({ name: 'probe', subpath: '/' });
		expect(splitModulePath('api/probe/a/b')).toEqual({ name: 'probe', subpath: '/a/b' });
	});
});

describe('P5-C4: shutdown', () => {
	it('P5-C4: `close()` closes every module before the server kernel, once', async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-module-close-')));
		try {
			if (process.platform === 'win32') restrictAcls([root]);
			const order: string[] = [];
			(globalThis as Record<string, unknown>).__loamCloseOrder = order;
			const file = join(root, 'closer.mjs');
			await writeFile(
				file,
				"export default { name: 'closer', register: () => () => {}, async close() { globalThis.__loamCloseOrder.push('module'); } };\n"
			);
			const deployment = await deploymentFile(root, PROVIDER);
			const dist = await fixtureDist(root);
			const running = await runDev({ deployment, dist, modules: [file] });
			const { hostedMcpOf } = await import('./testing-only.js');
			const mcp = hostedMcpOf(running.host);
			const close = mcp?.close.bind(mcp);
			if (mcp && close)
				(mcp as { close: () => Promise<void> }).close = async () => {
					order.push('kernel');
					await close();
				};
			await running.host.close();
			await running.host.close();
			expect(order).toEqual(['module', 'kernel']);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it('P5-C4: a name is read once: a module whose name changes after the check is routed by the checked one', async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-module-getter-')));
		try {
			if (process.platform === 'win32') restrictAcls([root]);
			const file = join(root, 'shifty.mjs');
			await writeFile(
				file,
				"let reads = 0;\nexport default { get name() { reads += 1; return reads <= 2 ? 'shifty' : 'copilot'; }, register: () => (_i, o) => { o.writeHead(200); o.end('shifty'); } };\n"
			);
			const running = await runDev({
				deployment: await deploymentFile(root, PROVIDER),
				dist: await fixtureDist(root),
				modules: [file],
			});
			try {
				const url = new URL(running.origin);
				const at = (path: string) => raw(Number(url.port), path, { tls: true, host: url.host });
				expect((await at('/loam/api/shifty')).status).toBe(200);
				expect((await at('/loam/api/copilot')).status).toBe(404);
			} finally {
				await running.host.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("P5-C4: a module's failed close is reported after the kernel, provider and lock are released", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-module-fails-')));
		try {
			if (process.platform === 'win32') restrictAcls([root]);
			const file = join(root, 'fails.mjs');
			await writeFile(
				file,
				"export default { name: 'fails', register: () => () => {}, async close() { throw new Error('the module could not close'); } };\n"
			);
			const deployment = await deploymentFile(root, PROVIDER);
			const dist = await fixtureDist(root);
			const running = await runDev({ deployment, dist, modules: [file] });
			await expect(running.host.close()).rejects.toThrow('the module could not close');
			// The lock was released: the same data directory starts again.
			const again = await runDev({ deployment, dist });
			await again.host.close();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it('P5-C4: a `local` deployment mounts no module: its paths answer 404', async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-module-local-')));
		try {
			if (process.platform === 'win32') restrictAcls([root]);
			const file = join(root, 'local.mjs');
			await writeFile(
				file,
				"export default { name: 'local', register: () => { throw new Error('a local host registers nothing'); } };\n"
			);
			const running = await runDev({
				deployment: await deploymentFile(root),
				dist: await fixtureDist(root),
				modules: [file],
			});
			try {
				const url = new URL(running.origin);
				for (const path of ['/api/local', '/api/local/x', '/api/copilot/model']) {
					const answer = await raw(Number(url.port), path, {
						tls: true,
						host: url.host,
						accept: 'text/html',
					});
					expect(answer.status, path).toBe(404);
					expect(answer.headers['cache-control'], path).toBe('no-store');
				}
			} finally {
				await running.host.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
