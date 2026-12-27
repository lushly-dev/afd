/**
 * The trust-record transport (phase 6 specification, 6.2; step 5), proved against the real host on the development
 * profile in this process, over TLS, with real sessions from the provider it mounts, never mocks: each of 6.2's refusals
 * before anything runs, the store unchanged; a person's routed write on the server kernel, journaled as the person, with
 * the snapshot's digest; and the provider's removal hook settling the removed sponsor's agent members once (A4, A8). The
 * hosted suite's P6-H5 repeats the shell's half in Chromium.
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import { SERVER_COMMANDS } from '@lushly-dev/loam-kernel/trust-records';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap, withBootstrapProvider } from './bootstrap.js';
import { type DevProfile, runDev } from './dev.js';
import { INERT_POLICY } from './headers.js';
import {
	createKernelCall,
	requestOf,
	runAsPerson,
	SKIP_SNAPSHOT_COMMANDS,
	sameOriginJson,
} from './kernel-call.js';
import { KERNEL_DATABASE, KERNEL_JOURNAL } from './mcp.js';
import { deploymentFile, fixtureDist, raw } from './test-support.js';
import { hostedMcpOf } from './testing-only.js';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const PROVIDER = `[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\nmethods = ["passkey", "password"]\n\n[site]\nbase_path = "${BASE}"\n\n`;

let profile: DevProfile;
let suiteRoot: string;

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

/** A session cookie for `email`, from a password sign-in at the provider. */
async function cookieFor(email: string): Promise<string> {
	const body = JSON.stringify({ email, password: PASSWORD });
	const answer = await request(`${BASE}api/auth/sign-in/email`, {
		headers: { origin: profile.origin, 'content-type': 'application/json' },
		body,
	});
	expect(answer.status).toBe(200);
	const set = [answer.headers['set-cookie'] ?? []].flat();
	return set.map((cookie) => cookie.split(';')[0]).join('; ');
}

const SHELL = () => ({ origin: profile.origin, 'content-type': 'application/json' });
/** Each cookie's person, whom the shell names in `Loam-Person` beside the body (step 5's trust review). */
const personOf = new Map<string, string>();
const kernelCall = (
	cookie: string | undefined,
	body: unknown,
	headers: Record<string, string> = SHELL()
) => {
	const person = cookie ? personOf.get(cookie) : undefined;
	return request(`${BASE}api/kernel/call`, {
		headers: {
			...headers,
			...(cookie ? { cookie } : {}),
			...(person ? { 'loam-person': person } : {}),
		},
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
};
const projectCount = () => {
	const database = new DatabaseSync(join(profile.data, KERNEL_DATABASE), { readOnly: true });
	try {
		return (
			database.prepare("SELECT COUNT(*) AS n FROM records WHERE tbl = 'project'").get() as {
				n: number;
			}
		).n;
	} finally {
		database.close();
	}
};

let owner: string;
let member: string;
let ids: Record<string, string>;
let organizationId: string;

beforeAll(async () => {
	suiteRoot = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-call-')));
	if (process.platform === 'win32') restrictAcls([suiteRoot]);
	const deployment = await deploymentFile(suiteRoot, PROVIDER);
	const dist = await fixtureDist(suiteRoot);
	const report = await runBootstrap({
		form: 'dev',
		deployment,
		slug: 'acme',
		name: 'Acme',
		ownerEmail: 'first@acme.example',
	});
	organizationId = report.organization.id;
	await withBootstrapProvider({ form: 'dev', deployment }, async ({ provider }) => {
		ids = await seedTestPeople(provider.auth, report.organization.id, [
			{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
			{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: PASSWORD },
		]);
	});
	profile = await runDev({ deployment, dist, rateLimit: TEST_RATE_LIMIT });
	owner = await cookieFor('olu@acme.example');
	member = await cookieFor('bea@acme.example');
	personOf.set(owner, ids['olu@acme.example'] as string);
	personOf.set(member, ids['bea@acme.example'] as string);
}, 120_000);
afterAll(async () => {
	await profile?.host.close();
	if (suiteRoot) await rm(suiteRoot, { recursive: true, force: true });
});

const CREATE = {
	command: 'project-create',
	input: { name: 'Delta' },
	scope: { workspace: 'acme' },
};

describe('6.2: the transport refuses before anything runs', () => {
	it.each([
		['GET', { method: 'GET' }, 403, 'REQUEST_NOT_SAME_ORIGIN'],
		[
			'text/plain',
			{ headers: { origin: 'ORIGIN', 'content-type': 'text/plain' } },
			403,
			'REQUEST_NOT_SAME_ORIGIN',
		],
		[
			'a foreign Origin',
			{ headers: { origin: 'https://evil.example', 'content-type': 'application/json' } },
			403,
			'REQUEST_NOT_SAME_ORIGIN',
		],
		[
			'no Origin',
			{ headers: { 'content-type': 'application/json' } },
			403,
			'REQUEST_NOT_SAME_ORIGIN',
		],
		[
			'Sec-Fetch-Site: cross-site',
			{
				headers: {
					origin: 'ORIGIN',
					'content-type': 'application/json',
					'sec-fetch-site': 'cross-site',
				},
			},
			403,
			'REQUEST_NOT_SAME_ORIGIN',
		],
	] as const)(
		'refuses %s 403 REQUEST_NOT_SAME_ORIGIN, the store unchanged',
		async (_label, options, status, code) => {
			const before = projectCount();
			const headers = Object.fromEntries(
				Object.entries((options as { headers?: Record<string, string> }).headers ?? SHELL()).map(
					([name, value]) => [name, value === 'ORIGIN' ? profile.origin : value]
				)
			);
			const answer = await request(`${BASE}api/kernel/call`, {
				method: (options as { method?: string }).method ?? 'POST',
				headers: { ...headers, cookie: owner },
				...((options as { method?: string }).method === 'GET'
					? {}
					: { body: JSON.stringify(CREATE) }),
			});
			expect(answer.status).toBe(status);
			expect(JSON.parse(answer.body)).toMatchObject({ code, suggestion: expect.any(String) });
			expect(answer.headers['access-control-allow-origin']).toBeUndefined();
			expect(answer.headers['cache-control']).toBe('no-store');
			expect(answer.headers['content-security-policy']).toBe(INERT_POLICY);
			expect(projectCount()).toBe(before);
		}
	);

	it('refuses an oversized body 413, a malformed one 400, no session 401, a foreign workspace 400, an unserved command 404', async () => {
		const before = projectCount();
		const big = await kernelCall(owner, { ...CREATE, input: { name: 'x'.repeat(2_000_000) } });
		expect([big.status, JSON.parse(big.body).code]).toEqual([413, 'REQUEST_TOO_LARGE']);
		const extra = await kernelCall(owner, { ...CREATE, actor: { kind: 'agent' } });
		expect([extra.status, JSON.parse(extra.body).code]).toEqual([400, 'REQUEST_INVALID']);
		const garbled = await kernelCall(owner, '{not json');
		expect(garbled.status).toBe(400);
		const none = await kernelCall(undefined, CREATE);
		expect([none.status, JSON.parse(none.body).code]).toEqual([401, 'UNAUTHORIZED']);
		const foreign = await kernelCall(owner, { ...CREATE, scope: { workspace: 'other' } });
		expect([foreign.status, JSON.parse(foreign.body).code]).toEqual([400, 'REQUEST_INVALID']);
		const unserved = await kernelCall(owner, { ...CREATE, command: 'member-invite' });
		expect([unserved.status, JSON.parse(unserved.body).code]).toEqual([
			404,
			'SERVER_COMMAND_NOT_SERVED',
		]);
		expect(projectCount()).toBe(before);
	});

	it('P5-C1: refuses unserved person-level settings and local/bulk notifications 404, and serves routed Step 16 writes 200', async () => {
		for (const bad of [
			{
				command: 'setting-set',
				input: { section: 'loam.appearance', key: 'theme', value: 'dark', level: 'person' },
			},
			{
				command: 'setting-reset',
				input: { section: 'loam.appearance', key: 'theme', level: 'person' },
			},
			{ command: 'notification-read', input: { notification: 'ntf_0123456789abcdef' } },
			{ command: 'notification-read', input: { all: true } },
			{ command: 'notification-archive', input: { all: true } },
			{
				command: 'notification-act',
				input: { notification: 'ntf_0123456789abcdef', answer: 'confirm' },
			},
		]) {
			const refused = await kernelCall(owner, { ...bad, scope: { workspace: 'acme' } });
			expect(
				[refused.status, JSON.parse(refused.body).code],
				`${bad.command} ${JSON.stringify(bad.input)}`
			).toEqual([404, 'SERVER_COMMAND_NOT_SERVED']);
		}

		// Served Step 16 commands: workspace `setting-set`, `autonomy-set`, `trust-record-migrate`.
		const setLimit = await kernelCall(owner, {
			command: 'setting-set',
			input: { section: 'loam.limits', key: 'messageBytes', value: 65_536, level: 'workspace' },
			scope: { workspace: 'acme' },
		});
		expect(setLimit.status, setLimit.body).toBe(200);
		expect(JSON.parse(setLimit.body).result.success).toBe(true);

		const setAuto = await kernelCall(owner, {
			command: 'autonomy-set',
			input: { level: 'person', cap: 'ask' },
			scope: { workspace: 'acme' },
		});
		expect(setAuto.status, setAuto.body).toBe(200);
		expect(JSON.parse(setAuto.body).result.success).toBe(true);

		const migrated = await kernelCall(owner, {
			command: 'trust-record-migrate',
			input: {},
			scope: { workspace: 'acme' },
		});
		expect(migrated.status, migrated.body).toBe(200);
		expect(JSON.parse(migrated.body).result.success).toBe(true);
	});

	it('refuses a call naming no person 400, and one naming another than the session 409 SESSION_CHANGED', async () => {
		const before = projectCount();
		const unnamed = await request(`${BASE}api/kernel/call`, {
			headers: { ...SHELL(), cookie: owner },
			body: JSON.stringify(CREATE),
		});
		expect([unnamed.status, JSON.parse(unnamed.body).code]).toEqual([400, 'REQUEST_INVALID']);
		const other = await request(`${BASE}api/kernel/call`, {
			headers: { ...SHELL(), cookie: owner, 'loam-person': ids['bea@acme.example'] as string },
			body: JSON.stringify(CREATE),
		});
		expect([other.status, JSON.parse(other.body).code]).toEqual([409, 'SESSION_CHANGED']);
		expect(JSON.parse(other.body).suggestion).toBeTruthy();
		expect(projectCount()).toBe(before);
	});

	it('reads the rule and the shape as 6.2 has them', () => {
		const incoming = (headers: Record<string, string | string[]>, method = 'POST') =>
			({ method, headers, headersDistinct: undefined }) as never;
		expect(
			sameOriginJson(
				incoming({ origin: 'https://a', 'content-type': 'application/json; charset=utf-8' }),
				'https://a'
			)
		).toBe(true);
		expect(
			sameOriginJson(
				incoming({
					origin: 'https://a',
					'content-type': 'application/json',
					'sec-fetch-site': 'same-site',
				}),
				'https://a'
			)
		).toBe(false);
		expect(requestOf('{"command":"project-list","input":{},"scope":{"workspace":"w"}}')).toEqual({
			command: 'project-list',
			input: {},
			scope: { workspace: 'w' },
		});
		expect(requestOf('{"command":"x","scope":{"workspace":"w"}}')).toBeUndefined();
		expect(
			requestOf('{"command":"x","input":1,"scope":{"workspace":"w","extra":1}}')
		).toBeUndefined();
		expect(requestOf('[]')).toBeUndefined();
	});
});

describe('6.2: a routed call runs on the server kernel as the person', () => {
	it("lands an owner's project-create in loam.sqlite, journaled as them, answering the snapshot's digest", async () => {
		const before = projectCount();
		const answer = await kernelCall(owner, CREATE);
		expect(answer.status).toBe(200);
		const body = JSON.parse(answer.body) as {
			result: { success: boolean; metadata?: Record<string, unknown> };
			generation: string;
		};
		expect(body.result.success).toBe(true);
		expect(body.result.metadata?.['dev.loam/seq']).toBeUndefined();
		expect(body.generation).toMatch(/^sha256:/);
		expect(projectCount()).toBe(before + 1);
		const journal = hostedMcpOf(profile.host).kernel;
		expect(journal).toBeDefined();
		const { readFileSync } = await import('node:fs');
		const lines = readFileSync(join(profile.data, KERNEL_JOURNAL), 'utf8').trim().split('\n');
		const entry = lines
			.map((line) => JSON.parse(line) as { command: string; actor?: { kind: string; id: string } })
			.find((each) => each.command === 'project-create');
		expect(entry?.actor).toMatchObject({ kind: 'human', id: ids['olu@acme.example'] });
		// The snapshot answers the same digest the call did, for the same person.
		const snapshot = JSON.parse(
			(
				await kernelCall(owner, {
					command: 'trust-record-snapshot',
					input: {},
					scope: { workspace: 'acme' },
				})
			).body
		) as { result: { data: { generation: string } } };
		expect(snapshot.result.data.generation).toBe(body.generation);
	});

	it('#5992: answers a snapshot whose generation the page holds with that alone, and the whole of one that changed', async () => {
		const ask = async (input: object) => {
			const { status, body } = await kernelCall(member, {
				command: 'trust-record-snapshot',
				input,
				scope: { workspace: 'acme' },
			});
			expect(status).toBe(200);
			const { result, generation } = JSON.parse(body) as {
				result: { data: { generation: string; projects?: unknown[] } };
				generation: string;
			};
			return { bytes: Buffer.byteLength(body), data: result.data, generation };
		};
		const whole = await ask({ closed: true });
		const known = whole.data.generation;
		const same = await ask({ closed: true, known });
		expect(same.data).toEqual({ generation: known, unchanged: true });
		expect(same.generation).toBe(known);
		// Of one size, whatever the snapshot holds.
		expect(same.bytes).toBeLessThan(400);
		const made = await kernelCall(owner, { ...CREATE, input: { name: 'Unchanged no more' } });
		expect(JSON.parse(made.body).result.success, made.body).toBe(true);
		const news = await ask({ closed: true, known });
		expect(news.generation).not.toBe(known);
		expect(news.data.projects).toHaveLength((whole.data.projects?.length ?? 0) + 1);
	});

	it("answers a refusal 200 with the server's code: a member's workspace-app-set", async () => {
		const answer = await kernelCall(member, {
			command: 'workspace-app-set',
			input: { instance: 'hello', enabled: false },
			scope: { workspace: 'acme' },
		});
		expect(answer.status).toBe(200);
		expect(JSON.parse(answer.body).result.error.code).toBe('OWNER_REQUIRED');
	});

	it('#5989: skips trust-record-snapshot for automation follow-up commands while keeping it for automation-list, app-version-files and trust mutations', async () => {
		const { parts } = hostedMcpOf(profile.host).kernel;
		expect(parts.callAs).toBeDefined();
		const callAsSpy = vi.spyOn(parts, 'callAs');
		try {
			const claimRes = await kernelCall(owner, {
				command: 'automation-claim',
				input: { executor: 'exe_0000000000000001', automations: [] },
				scope: { workspace: 'acme' },
			});
			expect(claimRes.status).toBe(200);
			const claimBody = JSON.parse(claimRes.body) as {
				result: { success: boolean };
				generation: string;
			};
			expect(claimBody.result.success).toBe(true);
			expect(claimBody.generation).toBe('');

			const runListRes = await kernelCall(owner, {
				command: 'automation-run-list',
				input: {},
				scope: { workspace: 'acme' },
			});
			expect(runListRes.status).toBe(200);
			const runListBody = JSON.parse(runListRes.body) as {
				result: { success: boolean };
				generation: string;
			};
			expect(runListBody.result.success).toBe(true);
			expect(runListBody.generation).toBe('');

			expect(callAsSpy.mock.calls.map(([, command]) => command)).toEqual([
				'automation-claim',
				'automation-run-list',
			]);

			// automation-list stays on the snapshot path so hidden tabs observe cross-device revocations and autonomy tightening.
			callAsSpy.mockClear();
			const listRes = await kernelCall(owner, {
				command: 'automation-list',
				input: {},
				scope: { workspace: 'acme' },
			});
			expect(listRes.status).toBe(200);
			const listBody = JSON.parse(listRes.body) as {
				result: { success: boolean };
				generation: string;
			};
			expect(listBody.result.success).toBe(true);
			expect(listBody.generation).toMatch(/^sha256:/);
			expect(callAsSpy.mock.calls.map(([, command]) => command)).toEqual([
				'automation-list',
				'trust-record-snapshot',
			]);

			// app-version-files stays on the snapshot path so owners and publishers observe revocations before installing.
			callAsSpy.mockClear();
			const filesRes = await kernelCall(owner, {
				command: 'app-version-files',
				input: { artifact: 'art_aaaaaaaaaaaaaaaaaaaa', version: 1 },
				scope: { workspace: 'acme' },
			});
			expect(filesRes.status).toBe(200);
			const filesBody = JSON.parse(filesRes.body) as {
				result: { success: boolean; error?: { code: string } };
				generation: string;
			};
			expect(filesBody.result.error?.code).toBe('APP_VERSION_NOT_FOUND');
			expect(filesBody.generation).toMatch(/^sha256:/);
			expect(callAsSpy.mock.calls.map(([, command]) => command)).toEqual([
				'app-version-files',
				'trust-record-snapshot',
			]);

			// Control: a trust-record mutation still rebuilds the snapshot and returns its digest.
			callAsSpy.mockClear();
			const mutateRes = await kernelCall(owner, {
				command: 'autonomy-set',
				input: { level: 'person', cap: 'ask' },
				scope: { workspace: 'acme' },
			});
			expect(mutateRes.status).toBe(200);
			const mutateBody = JSON.parse(mutateRes.body) as {
				result: { success: boolean };
				generation: string;
			};
			expect(mutateBody.result.success).toBe(true);
			expect(mutateBody.generation).toMatch(/^sha256:/);
			expect(callAsSpy.mock.calls.map(([, command]) => command)).toEqual([
				'autonomy-set',
				'trust-record-snapshot',
			]);
		} finally {
			callAsSpy.mockRestore();
		}
	});
});

describe("A4 and A8: the provider's removal settles the removed sponsor's agent members on the server", () => {
	it("an owner's removal of a sponsor suspends their agent, journaled once as that owner", async () => {
		const added = await kernelCall(owner, {
			command: 'agent-member-add',
			input: {
				name: 'Helper',
				sponsor: ids['bea@acme.example'],
				access: { workspace: true, projects: [] },
			},
			scope: { workspace: 'acme' },
		});
		const agent = JSON.parse(added.body).result as { success: boolean; data: { id: string } };
		expect(agent.success, added.body).toBe(true);
		// Seed a pending `sntf_*` confirmation for Bea before removal (phase 5 10.1.8): removing Bea must
		// retire it to `declined` so it cannot be confirmed even if she is later re-invited before expiry.
		const pendingId = 'sntf_bearemoval000001';
		const seedDb = new DatabaseSync(join(profile.data, KERNEL_DATABASE));
		try {
			seedDb.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)').run(
				'notification',
				pendingId,
				JSON.stringify({
					id: pendingId,
					workspace: 'acme',
					person: ids['bea@acme.example'],
					source: `agent:${agent.data.id}`,
					kind: 'confirmation',
					title: 'Create project',
					tone: 'warning',
					scope: { workspace: 'acme' },
					createdAt: Date.now(),
					confirmation: {
						command: 'project-create',
						caller: `agent:${agent.data.id}`,
						input: { name: 'AfterRemoval' },
						header: 'Requested by Helper for you',
						prompt: 'Allow project-create?',
						title: 'Create project',
						expiresAt: Date.now() + 600_000,
						state: 'pending',
					},
				})
			);
		} finally {
			seedDb.close();
		}
		const removed = await request(`${BASE}api/auth/organization/remove-member`, {
			headers: { ...SHELL(), cookie: owner },
			body: JSON.stringify({ organizationId, memberIdOrEmail: 'bea@acme.example' }),
		});
		expect(removed.status, removed.body).toBe(200);
		// Bea's old session was revoked on removal (401); even after signing back in as a non-member,
		// `/api/kernel/call` `notification-act` is refused `WORKSPACE_NOT_MEMBER`, and her pending `sntf_*` is declined.
		const beaOld = await kernelCall(member, {
			command: 'notification-act',
			input: { notification: pendingId, answer: 'confirm' },
			scope: { workspace: 'acme' },
		});
		expect(beaOld.status, beaOld.body).toBe(401);
		const beaReauth = await cookieFor('bea@acme.example');
		personOf.set(beaReauth, ids['bea@acme.example'] as string);
		const beaAct = await kernelCall(beaReauth, {
			command: 'notification-act',
			input: { notification: pendingId, answer: 'confirm' },
			scope: { workspace: 'acme' },
		});
		expect(beaAct.status, beaAct.body).toBe(200);
		expect(JSON.parse(beaAct.body).result.error.code).toBe('WORKSPACE_NOT_MEMBER');
		const { readFileSync } = await import('node:fs');
		const settles = readFileSync(join(profile.data, KERNEL_JOURNAL), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as { command: string; actor?: unknown; input?: unknown })
			.filter((each) => each.command === 'agent-member-settle');
		expect(settles).toHaveLength(1);
		// The remover, read from the role paths' hook, which has the request's session (A8).
		expect(settles[0]?.actor).toEqual({ kind: 'human', id: ids['olu@acme.example'] });
		expect(settles[0]?.input).toEqual({
			agents: [{ agent: agent.data.id, suspended: 'sponsor-left' }],
		});
		const database = new DatabaseSync(join(profile.data, KERNEL_DATABASE), { readOnly: true });
		try {
			const row = database
				.prepare("SELECT value FROM records WHERE tbl = 'agent-member' AND id = ?")
				.get(agent.data.id) as { value: string };
			expect(JSON.parse(row.value)).toMatchObject({
				status: 'suspended',
				suspended: 'sponsor-left',
			});
			const ntfRow = database
				.prepare("SELECT value FROM records WHERE tbl = 'notification' AND id = ?")
				.get(pendingId) as { value: string };
			expect(JSON.parse(ntfRow.value).confirmation.state).toBe('declined');
		} finally {
			database.close();
		}
	});
});

describe('#3845: hosted connected-agent project visibility for owners', () => {
	it('#3845: GET /loam/connected-agents reveals enterable narrowed projects and SPONSOR_PROJECT_LOST to owners, matching the server kernel, and hides them from non-owners', async () => {
		const { connectAgent } = await import('@lushly-dev/loam-identity');
		const { AUTH_DATABASE } = await import('./provider.js');
		const dir = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-3845-')));
		if (process.platform === 'win32') restrictAcls([dir]);
		const deployment = await deploymentFile(dir, PROVIDER);
		const dist = await fixtureDist(dir);
		const report = await runBootstrap({
			form: 'dev',
			deployment,
			slug: 'acme',
			name: 'Acme',
			ownerEmail: 'first@acme.example',
		});
		let seededIds: Record<string, string> = {};
		let connectedId = '';
		await withBootstrapProvider({ form: 'dev', deployment }, async ({ provider }) => {
			seededIds = await seedTestPeople(provider.auth, report.organization.id, [
				{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
				{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: PASSWORD },
				{ email: 'eve@acme.example', name: 'Eve', role: 'member', password: PASSWORD },
			]);
			const connected = await connectAgent((await provider.auth.$context).adapter as never, {
				workspace: 'acme',
				person: seededIds['bea@acme.example'] as string,
				client: { id: 'https://agent.example/meta.json', name: 'Bea CLI', host: 'agent.example' },
				scopes: ['openid'],
			});
			connectedId = connected.id;
		});
		const dev = await runDev({ deployment, dist, rateLimit: TEST_RATE_LIMIT });
		try {
			const url = new URL(dev.origin);
			const req = (
				path: string,
				options: { method?: string; headers?: Record<string, string>; body?: string } = {}
			) =>
				raw(Number(url.port), path, {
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
			const signInCookie = async (email: string) => {
				const answer = await req(`${BASE}api/auth/sign-in/email`, {
					headers: { origin: dev.origin, 'content-type': 'application/json' },
					body: JSON.stringify({ email, password: PASSWORD }),
				});
				expect(answer.status).toBe(200);
				return [answer.headers['set-cookie'] ?? []]
					.flat()
					.map((c) => c.split(';')[0])
					.join('; ');
			};
			const oluCookie = await signInCookie('olu@acme.example');
			const beaCookie = await signInCookie('bea@acme.example');
			const eveCookie = await signInCookie('eve@acme.example');
			const callKernel = (cookie: string, person: string, command: string, input: unknown) =>
				req(`${BASE}api/kernel/call`, {
					headers: {
						origin: dev.origin,
						'content-type': 'application/json',
						cookie,
						'loam-person': person,
					},
					body: JSON.stringify({ command, input, scope: { workspace: 'acme' } }),
				});

			// Create: open project (everyone enters), Bea-only restricted project (Olu cannot enter),
			// and Olu-only restricted project (Olu enters, Bea cannot — simulating sponsor losing access).
			const openRes = JSON.parse(
				(
					await callKernel(oluCookie, seededIds['olu@acme.example'] as string, 'project-create', {
						name: 'Open',
					})
				).body
			) as { result: { data: { id: string } } };
			const beaOnlyRes = JSON.parse(
				(
					await callKernel(beaCookie, seededIds['bea@acme.example'] as string, 'project-create', {
						name: 'BeaSecret',
						access: { mode: 'restricted', members: [seededIds['bea@acme.example'] as string] },
					})
				).body
			) as { result: { data: { id: string } } };
			const oluOnlyRes = JSON.parse(
				(
					await callKernel(oluCookie, seededIds['olu@acme.example'] as string, 'project-create', {
						name: 'OluVault',
						access: { mode: 'restricted', members: [seededIds['olu@acme.example'] as string] },
					})
				).body
			) as { result: { data: { id: string } } };
			const openId = openRes.result.data.id;
			const beaOnlyId = beaOnlyRes.result.data.id;
			const oluOnlyId = oluOnlyRes.result.data.id;

			// Narrow Bea's connected agent to [openId, beaOnlyId, oluOnlyId].
			const authDb = new DatabaseSync(join(dev.data, AUTH_DATABASE));
			try {
				const updated = authDb
					.prepare('UPDATE loam_connected_agent SET access = ? WHERE agentId = ?')
					.run(
						JSON.stringify({ workspace: true, projects: [openId, beaOnlyId, oluOnlyId] }),
						connectedId
					);
				expect(updated.changes).toBe(1);
			} finally {
				authDb.close();
			}

			// Owner Olu calling GET /loam/connected-agents sees [openId, oluOnlyId], withheldProjects: 1 (beaOnlyId),
			// and sponsorProjectLost: true (Bea cannot enter oluOnlyId).
			const oluAgents = await req(`${BASE}api/auth/loam/connected-agents`, {
				method: 'GET',
				headers: { cookie: oluCookie },
			});
			expect(oluAgents.status, oluAgents.body).toBe(200);
			const oluRow = (
				JSON.parse(oluAgents.body) as {
					agents: {
						id: string;
						access: { workspace: boolean; projects: string[] };
						withheldProjects?: number;
						sponsorProjectLost?: boolean;
					}[];
				}
			).agents.find((each) => each.id === connectedId);
			expect(oluRow).toMatchObject({
				access: { workspace: true, projects: [openId, oluOnlyId] },
				withheldProjects: 1,
				sponsorProjectLost: true,
			});
			expect(oluAgents.body).not.toContain(beaOnlyId);

			// Server kernel's agent-member-list for owner Olu matches: same visible projects, hiddenProjects: 1, SPONSOR_PROJECT_LOST.
			const serverListed = await runAsPerson(hostedMcpOf(dev.host).kernel)(
				{ person: seededIds['olu@acme.example'] as string, role: 'owner', digest: '' },
				'agent-member-list',
				{},
				{ workspace: 'acme' }
			);
			expect(serverListed.result.success).toBe(true);
			const serverRow = (
				serverListed.result.data as {
					agents: {
						id: string;
						access: { workspace: boolean; projects: string[] };
						hiddenProjects: number;
						warnings?: string[];
					}[];
				}
			).agents.find((each) => each.id === connectedId);
			expect(serverRow).toMatchObject({
				access: { workspace: true, projects: [openId, oluOnlyId] },
				hiddenProjects: 1,
				warnings: ['SPONSOR_PROJECT_LOST'],
			});

			// Non-owner Eve calling GET /loam/connected-agents still sees no project ids and no sponsorProjectLost.
			const eveAgents = await req(`${BASE}api/auth/loam/connected-agents`, {
				method: 'GET',
				headers: { cookie: eveCookie },
			});
			expect(eveAgents.status, eveAgents.body).toBe(200);
			expect(eveAgents.body).not.toContain(openId);
			expect(eveAgents.body).not.toContain(beaOnlyId);
			expect(eveAgents.body).not.toContain(oluOnlyId);
			const eveRow = (
				JSON.parse(eveAgents.body) as {
					agents: {
						id: string;
						access: { workspace: boolean; projects: string[] };
						withheldProjects?: number;
						sponsorProjectLost?: boolean;
					}[];
				}
			).agents.find((each) => each.id === connectedId);
			expect(eveRow).toMatchObject({
				access: { workspace: true, projects: [] },
				withheldProjects: 3,
			});
			expect(eveRow?.sponsorProjectLost).toBeUndefined();

			// Unauthenticated caller is refused with no project names.
			const anon = await req(`${BASE}api/auth/loam/connected-agents`, { method: 'GET' });
			expect(anon.status).toBe(401);
			expect(anon.body).not.toContain(openId);
			expect(anon.body).not.toContain(beaOnlyId);
			expect(anon.body).not.toContain(oluOnlyId);
		} finally {
			await dev.host.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe('6.2 row 3 over stubs: what the session read answers', () => {
	const stubbed = (getSession: () => Promise<unknown>) => {
		const sent: { status?: number; body?: string } = {};
		const outgoing = {
			headersSent: false,
			writeHead(status: number) {
				sent.status = status;
			},
			end(body: string) {
				sent.body = body;
			},
		};
		const call = createKernelCall({
			origin: 'https://loam.example',
			maxBodyBytes: 10_000,
			kernel: { parts: {} } as never,
			provider: { workspace: 'acme', auth: { api: { getSession } } } as never,
		});
		const body = Buffer.from(JSON.stringify(CREATE));
		const incoming = Object.assign([body], {
			method: 'POST',
			headers: {
				origin: 'https://loam.example',
				'content-type': 'application/json',
				'content-length': String(body.length),
				'loam-person': 'agt_aaaaaaaaaaaaaaaaaaaa',
			},
		});
		return { run: () => call(incoming as never, outgoing as never), sent };
	};

	it('answers an agent member’s session 401 AGENT_CANNOT_SIGN_IN', async () => {
		const { run, sent } = stubbed(async () => ({ user: { id: 'agt_aaaaaaaaaaaaaaaaaaaa' } }));
		await run();
		expect([sent.status, JSON.parse(sent.body as string).code]).toEqual([
			401,
			'AGENT_CANNOT_SIGN_IN',
		]);
	});

	it('answers a session read that failed 503 SERVER_UNAVAILABLE, never a sign-in prompt', async () => {
		const { run, sent } = stubbed(async () => {
			throw new Error('database is locked');
		});
		await run();
		expect([sent.status, JSON.parse(sent.body as string).code]).toEqual([
			503,
			'SERVER_UNAVAILABLE',
		]);
	});
});

describe('6.2 row 6: runAsPerson snapshot skipping (#5989)', () => {
	const expectedSkipped = [
		'app-event-append',
		'automation-claim',
		'automation-create',
		'automation-delete',
		'automation-run-list',
		'automation-settle',
	];

	function stubbedRun() {
		const called: string[] = [];
		const fakeKernel = {
			parts: {
				admitPrincipal: () => ({ id: 'p1' }),
				retirePrincipal: () => {},
				callAs: async (_principal: unknown, command: string) => {
					called.push(command);
					if (command === 'trust-record-snapshot') {
						return { success: true, data: { generation: 'sha256:abc' } };
					}
					return { success: true, data: { ok: true } };
				},
			},
		};
		return {
			called,
			run: runAsPerson(fakeKernel as never),
			who: { person: 'usr_1', role: 'owner' as const, digest: '' },
		};
	}

	it('skips trust-record-snapshot for the 6 automation follow-up commands and keeps trust-record-snapshot for automation-list', async () => {
		const { called, run, who } = stubbedRun();
		for (const command of expectedSkipped) {
			called.length = 0;
			const answered = await run(who, command, {}, { workspace: 'acme' });
			expect(answered.generation, command).toBe('');
			expect(called, command).toEqual([command]);
		}

		// automation-list must keep rebuilding the snapshot so hidden tabs detect cross-device changes.
		called.length = 0;
		const listed = await run(who, 'automation-list', {}, { workspace: 'acme' });
		expect(listed.generation).toBe('sha256:abc');
		expect(called).toEqual(['automation-list', 'trust-record-snapshot']);
	});

	it('keeps trust-record-snapshot for app-version-files, every other SERVER_COMMANDS entry, and unknown commands', async () => {
		expect([...SKIP_SNAPSHOT_COMMANDS].sort()).toEqual(expectedSkipped);
		const { called, run, who } = stubbedRun();

		const expectedWithSnapshot = [
			...SERVER_COMMANDS.filter(
				(name) => name !== 'trust-record-snapshot' && !expectedSkipped.includes(name)
			),
			'future-new-command',
		];
		expect(expectedWithSnapshot).toContain('app-version-files');
		for (const command of expectedWithSnapshot) {
			called.length = 0;
			const answered = await run(who, command, {}, { workspace: 'acme' });
			expect(answered.generation, command).toBe('sha256:abc');
			expect(called, command).toEqual([command, 'trust-record-snapshot']);
		}

		// trust-record-snapshot returns its own generation without invoking itself twice.
		called.length = 0;
		const snap = await run(who, 'trust-record-snapshot', {}, { workspace: 'acme' });
		expect(snap.generation).toBe('sha256:abc');
		expect(called).toEqual(['trust-record-snapshot']);
	});
});
