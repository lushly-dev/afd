/**
 * P5-C6 on the real host (phase 5 specification, 10.2.4; T36): `POST <base>api/copilot/call` in a hosted `provider`
 * deployment with `[copilot]`, over TLS with real sessions: the session gate, the request body limit, the strict
 * `{ command, input, scope, session, taint? }` with a `cps_` session and failing closed on an unknown taint source,
 * `COPILOT_SERVER_COMMANDS` (every other command `404 SERVER_COMMAND_NOT_SERVED`), the workspace, and the call run as
 * `{ kind: 'agent', id: 'copilot', onBehalfOf: person }` on `interface: 'agent'`, journaled so, its default `ask` an
 * `sntf_*` bound to the session, answered `200 { result, generation }`.
 */

import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap, withBootstrapProvider } from './bootstrap.js';
import { type DevProfile, runDev } from './dev.js';
import { INERT_POLICY } from './headers.js';
import { COPILOT_SERVER_COMMANDS, KERNEL_JOURNAL } from './mcp.js';
import { deploymentFile, fixtureDist, raw } from './test-support.js';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const SESSION = 'cps_0123456789abcdef';
const COPILOT = `[copilot]\n\n[[copilot.providers]]\nid = "scripted"\nkind = "test"\nmodel = "script"\n\n`;
const PROVIDER = (hello: string) =>
	`[apps.hello]\napp = "hello"\npackage = ${JSON.stringify(hello)}\n\n[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\nmethods = ["passkey", "password"]\n\n[site]\nbase_path = "${BASE}"\n\n${COPILOT}`;

let profile: DevProfile;
let root: string;
let owner: string;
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

const call = (body: unknown, extra: { cookie?: string; person?: string | null } = {}) =>
	request(`${BASE}api/copilot/call`, {
		headers: {
			origin: profile.origin,
			'content-type': 'application/json',
			cookie: extra.cookie ?? owner,
			...(extra.person === null
				? {}
				: { 'loam-person': extra.person ?? (ids['olu@acme.example'] as string) }),
		},
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});

const CALL = (command: string, input: unknown = {}) => ({
	command,
	input,
	scope: { workspace: 'acme' },
	session: SESSION,
});

const codeOf = (answer: { body: string }) => (JSON.parse(answer.body) as { code: string }).code;

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-copilot-call-')));
	if (process.platform === 'win32') restrictAcls([root]);
	const { mkdir, writeFile } = await import('node:fs/promises');
	await mkdir(join(root, 'hello'));
	await writeFile(join(root, 'hello', 'app-manifest.json'), '{"plugin":{"kind":"native"}}');
	const deployment = await deploymentFile(root, PROVIDER(join(root, 'hello')));
	const dist = await fixtureDist(root);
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
		]);
	});
	profile = await runDev({ deployment, dist, rateLimit: TEST_RATE_LIMIT });
	owner = await cookieFor('olu@acme.example');
}, 120_000);
afterAll(async () => {
	await profile?.host.close();
	if (root) await rm(root, { recursive: true, force: true });
});

describe('P5-C6: `api/copilot/call` (10.2.4, T36)', () => {
	it('P5-C6: refuses before the body is read: origin, session, person', async () => {
		const foreign = await request(`${BASE}api/copilot/call`, {
			headers: {
				origin: 'https://evil.example',
				'content-type': 'application/json',
				cookie: owner,
			},
			body: JSON.stringify(CALL('project-list')),
		});
		expect([foreign.status, codeOf(foreign)]).toEqual([403, 'REQUEST_NOT_SAME_ORIGIN']);
		const none = await call(CALL('project-list'), { cookie: '' });
		expect([none.status, codeOf(none)]).toEqual([401, 'UNAUTHORIZED']);
		const changed = await call(CALL('project-list'), { person: 'someone-else' });
		expect([changed.status, codeOf(changed)]).toEqual([409, 'SESSION_CHANGED']);
	});

	it('P5-C6: refuses a malformed call 400: no or a bad session, an extra key, an unknown taint source', async () => {
		const { session: _session, ...noSession } = CALL('project-list');
		for (const body of [
			'nope',
			noSession,
			{ ...CALL('project-list'), session: 'cps_short' },
			{ ...CALL('project-list'), session: 'sess_0123456789abcdef' },
			{ ...CALL('project-list'), extra: true },
			{ ...CALL('project-list'), scope: { workspace: 'acme', project: '' } },
			{ ...CALL('project-list'), taint: { sources: ['nowhere'] } },
			{ ...CALL('project-list'), taint: { sources: [] } },
			{ ...CALL('project-list'), taint: { sources: ['shell', 'shell'] } },
			{ ...CALL('project-list'), taint: { sources: ['shell'], more: 1 } },
		]) {
			const answer = await call(body);
			expect([answer.status, codeOf(answer)], JSON.stringify(body)).toEqual([
				400,
				'REQUEST_INVALID',
			]);
		}
		const foreign = await call({ ...CALL('project-list'), scope: { workspace: 'other' } });
		expect([foreign.status, codeOf(foreign)]).toEqual([400, 'REQUEST_INVALID']);
	});

	it('P5-C6: serves exactly `COPILOT_SERVER_COMMANDS`, every other command 404 before any principal', async () => {
		expect(COPILOT_SERVER_COMMANDS).toHaveLength(24);
		for (const command of [
			'trust-record-snapshot',
			'trust-record-migrate',
			'workspace-app-set',
			'agent-member-add',
			'setting-set',
			'setting-reset',
			'autonomy-set',
			'experiment-enable',
			'notification-act',
			'copilot-session-start',
			'member-invite',
			// A name the allow-list does not hold, such as an app's: the copilot reaches apps in the browser, never here.
			'hello-run',
		]) {
			const answer = await call(CALL(command));
			expect([answer.status, codeOf(answer)], command).toEqual([404, 'SERVER_COMMAND_NOT_SERVED']);
			expect(answer.headers['cache-control']).toBe('no-store');
			expect(answer.headers['content-security-policy']).toBe(INERT_POLICY);
		}
	});

	it('P5-C6: runs a read as the copilot for the person, journaled so, with the snapshot digest', async () => {
		const answer = await call(CALL('project-list'));
		expect(answer.status).toBe(200);
		const { result, generation } = JSON.parse(answer.body) as {
			result: { success: boolean; metadata?: Record<string, unknown> };
			generation: string;
		};
		expect(result.success).toBe(true);
		expect(result.metadata?.['dev.loam/seq']).toBeUndefined();
		expect(generation).toMatch(/.+/);
		const lines = (await readFile(join(profile.data, KERNEL_JOURNAL), 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const entry = lines.findLast((each) => each.command === 'project-list');
		expect(entry?.actor).toEqual({
			kind: 'agent',
			id: 'copilot',
			onBehalfOf: ids['olu@acme.example'],
		});
		expect((entry?.contextDigest as { interface?: string } | undefined)?.interface).toBe('agent');
	});

	it('P5-C6: a write asks by default: CONFIRMATION_PENDING with an sntf_* the session can read back', async () => {
		const asked = await call(CALL('project-create', { name: 'From the copilot' }));
		expect(asked.status).toBe(200);
		const { result } = JSON.parse(asked.body) as {
			result: { success: boolean; error?: { code: string; details?: { notification?: string } } };
		};
		expect(result.error?.code).toBe('CONFIRMATION_PENDING');
		const notification = result.error?.details?.notification as string;
		expect(notification).toMatch(/^sntf_[a-z0-9]{16}$/);
		const own = await call(CALL('confirmation-get', { notification }));
		expect(JSON.parse(own.body).result.data.state).toBe('pending');
		const other = await call({
			...CALL('confirmation-get', { notification }),
			session: 'cps_fedcba9876543210',
		});
		expect(JSON.parse(other.body).result.error.code).toBe('NOTIFICATION_NOT_FOUND');
	});

	it('P5-C6: takes a configured instance as a taint source, and answers a body over `request_body_bytes` 413', async () => {
		const tainted = await call({ ...CALL('project-list'), taint: { sources: ['hello', 'shell'] } });
		expect(tainted.status).toBe(200);
		expect(JSON.parse(tainted.body).result.success).toBe(true);
		const big = await call(CALL('project-list', { pad: 'x'.repeat(1_100_000) }));
		expect([big.status, codeOf(big)]).toEqual([413, 'REQUEST_TOO_LARGE']);
		expect(JSON.parse(big.body).suggestion).toContain('request_body_bytes');
		const bad = await call('nope');
		expect(JSON.parse(bad.body).suggestion).toContain('session');
	});
});
