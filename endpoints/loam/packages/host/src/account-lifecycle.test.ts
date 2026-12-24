/**
 * End-to-end hosted account deletion and data export (phase 3 specification, 5.4, 11; D184, #2771):
 * proved against the real host on the development profile over TLS, with real `auth.sqlite`, `loam.sqlite`,
 * and `journal.jsonl`:
 *
 * - `POST /loam/account/export`: returns Bea's provider metadata + server personal store (`sntf_*`, `settings`)
 *   + Bea's own secret-redacted `journal.jsonl` entries (never Olu's or Cy's, zero secrets or human `actor.label`).
 * - `POST /loam/account/delete`: refuses sole owner Olu (`MEMBER_LAST_OWNER`) with zero side effects;
 *   deletes member Bea across `auth.sqlite` and `loam.sqlite`, strips Bea from restricted `project.access.members`
 *   (and updates live server kernel project cache), suspends Bea's sponsored installed `agent-member` as
 *   `sponsor-left`, preserves opaque `createdBy`/`updatedBy` on shared records, and keeps `journal.jsonl`
 *   strictly append-only (all prior lines byte-for-byte unchanged).
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap, withBootstrapProvider } from './bootstrap.js';
import { type DevProfile, runDev } from './dev.js';
import { KERNEL_DATABASE, KERNEL_JOURNAL } from './mcp.js';
import { deploymentFile, fixtureDist, raw } from './test-support.js';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const PROVIDER = `[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\nmethods = ["passkey", "password"]\n\n[site]\nbase_path = "${BASE}"\n\n`;

let profile: DevProfile;
let suiteRoot: string;
let ownerCookie: string;
let beaCookie: string;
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
	expect(answer.status, answer.body).toBe(200);
	const set = [answer.headers['set-cookie'] ?? []].flat();
	return set.map((cookie) => cookie.split(';')[0]).join('; ');
}

const SHELL = () => ({ origin: profile.origin, 'content-type': 'application/json' });
const personOf = new Map<string, string>();
const kernelCall = (cookie: string, body: unknown) =>
	request(`${BASE}api/kernel/call`, {
		headers: {
			...SHELL(),
			cookie,
			'loam-person': personOf.get(cookie) as string,
		},
		body: JSON.stringify(body),
	});

beforeAll(async () => {
	suiteRoot = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-lifecycle-')));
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
	await withBootstrapProvider({ form: 'dev', deployment }, async ({ provider }) => {
		ids = await seedTestPeople(provider.auth, report.organization.id, [
			{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
			{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: PASSWORD },
			{ email: 'cy@acme.example', name: 'Cy', role: 'member', password: PASSWORD },
		]);
	});
	profile = await runDev({ deployment, dist, rateLimit: TEST_RATE_LIMIT });
	ownerCookie = await cookieFor('olu@acme.example');
	beaCookie = await cookieFor('bea@acme.example');
	personOf.set(ownerCookie, ids['olu@acme.example'] as string);
	personOf.set(beaCookie, ids['bea@acme.example'] as string);
}, 120_000);

afterAll(async () => {
	await profile?.host.close();
	if (suiteRoot) await rm(suiteRoot, { recursive: true, force: true });
});

describe('D184 hosted lifecycle: account export and account deletion', { timeout: 60_000 }, () => {
	it('exports only Bea’s provider metadata, server personal store, and own redacted journal entries; refuses sole owner deletion; deletes Bea cleanly while keeping journal.jsonl strictly append-only', async () => {
		const oluId = ids['olu@acme.example'] as string;
		const beaId = ids['bea@acme.example'] as string;
		const cyId = ids['cy@acme.example'] as string;

		// 1. Olu creates a restricted project naming [Olu, Bea, Cy] and installs an agent sponsored by Bea.
		const vaultResp = await kernelCall(ownerCookie, {
			command: 'project-create',
			input: { name: 'Vault', access: { mode: 'restricted', members: [oluId, beaId, cyId] } },
			scope: { workspace: 'acme' },
		});
		expect(vaultResp.status, vaultResp.body).toBe(200);
		const vaultId = JSON.parse(vaultResp.body).result.data.id as string;

		const agentResp = await kernelCall(ownerCookie, {
			command: 'agent-member-add',
			input: {
				name: 'Bea Helper',
				sponsor: beaId,
				access: { workspace: true, projects: 'sponsor' },
			},
			scope: { workspace: 'acme' },
		});
		expect(agentResp.status, agentResp.body).toBe(200);
		const agentId = JSON.parse(agentResp.body).result.data.id as string;

		// 2. Bea creates a shared project (recording her opaque id in createdBy/updatedBy) and confirms her agent.
		const beaProjResp = await kernelCall(beaCookie, {
			command: 'project-create',
			input: { name: 'Bea Shared' },
			scope: { workspace: 'acme' },
		});
		expect(beaProjResp.status, beaProjResp.body).toBe(200);
		const beaProjId = JSON.parse(beaProjResp.body).result.data.id as string;

		const confirmResp = await kernelCall(beaCookie, {
			command: 'agent-member-confirm',
			input: { agent: agentId },
			scope: { workspace: 'acme' },
		});
		expect(confirmResp.status, confirmResp.body).toBe(200);

		// Seed personal server rows for Bea and Cy in loam.sqlite.
		const seedDb = new DatabaseSync(join(profile.data, KERNEL_DATABASE));
		try {
			seedDb.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)').run(
				'notification',
				'sntf_bea_1',
				JSON.stringify({
					id: 'sntf_bea_1',
					person: beaId,
					title: 'Bea notice',
					ckey: 'internal-only',
				})
			);
			seedDb
				.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)')
				.run(
					'notification',
					'sntf_cy_1',
					JSON.stringify({ id: 'sntf_cy_1', person: cyId, title: 'Cy notice' })
				);
			seedDb
				.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)')
				.run(
					'settings',
					`loam.settings~${beaId}`,
					JSON.stringify({ id: `loam.settings~${beaId}`, value: { density: 'compact' } })
				);
			seedDb
				.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)')
				.run(
					'settings',
					`loam.settings~${cyId}`,
					JSON.stringify({ id: `loam.settings~${cyId}`, value: { density: 'comfortable' } })
				);
			// The IDs an engine knows Bea and Cy by, as the relay keeps them (#5639).
			for (const person of [beaId, cyId]) {
				const row = { id: `acme~~mail~mail~${person}`, account: `acct_of_${person}` };
				seedDb
					.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)')
					.run('engine-account', row.id, JSON.stringify(row));
				// Two of each person's hosted tasks (#5678).
				for (const id of [`jobs:${person}`, `mail:${person}`])
					seedDb
						.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)')
						.run('relay-task', id, JSON.stringify({ id, person, state: 'running' }));
			}
		} finally {
			seedDb.close();
		}

		// 3. Bea exports her account: receives provider metadata + server personal store + own journal entries.
		const exportResp = await request(`${BASE}api/auth/loam/account/export`, {
			headers: { ...SHELL(), cookie: beaCookie },
			body: '{}',
		});
		expect(exportResp.status, exportResp.body).toBe(200);
		const exported = JSON.parse(exportResp.body) as {
			provider: { account: { id: string; email: string } };
			server: {
				personal: {
					settings: Array<{ id: string }>;
					notifications: Array<{ id: string; ckey?: string }>;
				};
				journal: Array<{ command: string; actor?: { kind: string; id: string; label?: string } }>;
			};
		};
		expect(exported.provider.account).toMatchObject({ id: beaId, email: 'bea@acme.example' });
		expect(exported.server.personal.settings.map((s) => s.id)).toEqual([`loam.settings~${beaId}`]);
		expect(exported.server.personal.notifications.map((n) => n.id)).toEqual(['sntf_bea_1']);
		expect(exported.server.personal.notifications[0]?.ckey).toBeUndefined();
		expect(exported.server.journal.length).toBeGreaterThanOrEqual(2);
		for (const entry of exported.server.journal) {
			expect(entry.actor?.id).toBe(beaId);
			expect(entry.actor?.label).toBeUndefined();
		}
		expect(exportResp.body).not.toContain(PASSWORD);
		expect(exportResp.body).not.toContain('sntf_cy_1');
		expect(exportResp.body).not.toContain('acct_of_');
		expect(exportResp.body).not.toContain('olu@acme.example');

		// 4. Sole owner Olu cannot delete their account.
		const soleOwnerDelete = await request(`${BASE}api/auth/loam/account/delete`, {
			headers: { ...SHELL(), cookie: ownerCookie },
			body: '{}',
		});
		expect(soleOwnerDelete.status, soleOwnerDelete.body).toBe(400);
		expect(JSON.parse(soleOwnerDelete.body)).toMatchObject({ code: 'MEMBER_LAST_OWNER' });

		// Snapshot journal.jsonl raw lines before Bea deletes her account.
		const journalPath = join(profile.data, KERNEL_JOURNAL);
		const priorJournalLines = readFileSync(journalPath, 'utf8').trim().split('\n');

		// 5. Bea deletes her own account.
		const deleteResp = await request(`${BASE}api/auth/loam/account/delete`, {
			headers: { ...SHELL(), cookie: beaCookie },
			body: '{}',
		});
		expect(deleteResp.status, deleteResp.body).toBe(200);
		expect(JSON.parse(deleteResp.body)).toEqual({ deleted: true, userId: beaId });

		// 6. Inspect loam.sqlite: personal records gone, Cy intact, Vault stripped + epoch bumped, Bea Shared opaque IDs kept, Bea Helper suspended.
		const checkDb = new DatabaseSync(join(profile.data, KERNEL_DATABASE), { readOnly: true });
		try {
			expect(
				checkDb
					.prepare("SELECT id FROM records WHERE tbl = 'notification' AND id = 'sntf_bea_1'")
					.get()
			).toBeUndefined();
			expect(
				checkDb
					.prepare("SELECT id FROM records WHERE tbl = 'notification' AND id = 'sntf_cy_1'")
					.get()
			).toBeDefined();
			expect(
				checkDb
					.prepare("SELECT id FROM records WHERE tbl = 'settings' AND id = ?")
					.get(`loam.settings~${beaId}`)
			).toBeUndefined();
			expect(
				checkDb
					.prepare("SELECT id FROM records WHERE tbl = 'settings' AND id = ?")
					.get(`loam.settings~${cyId}`)
			).toBeDefined();

			expect(checkDb.prepare("SELECT id FROM records WHERE tbl = 'engine-account'").all()).toEqual([
				{ id: `acme~~mail~mail~${cyId}` },
			]);
			expect(
				checkDb.prepare("SELECT id FROM records WHERE tbl = 'relay-task' ORDER BY id").all()
			).toEqual([{ id: `jobs:${cyId}` }, { id: `mail:${cyId}` }]);

			const vaultRow = JSON.parse(
				(
					checkDb
						.prepare("SELECT value FROM records WHERE tbl = 'project' AND id = ?")
						.get(vaultId) as { value: string }
				).value
			);
			expect(vaultRow.access).toEqual({ mode: 'restricted', members: [oluId, cyId] });
			expect(vaultRow.memberEpoch).toBeGreaterThanOrEqual(1);

			const sharedRow = JSON.parse(
				(
					checkDb
						.prepare("SELECT value FROM records WHERE tbl = 'project' AND id = ?")
						.get(beaProjId) as { value: string }
				).value
			);
			expect(sharedRow.createdBy).toBe(beaId);
			expect(sharedRow.updatedBy).toBe(beaId);

			const agentRow = JSON.parse(
				(
					checkDb
						.prepare("SELECT value FROM records WHERE tbl = 'agent-member' AND id = ?")
						.get(agentId) as { value: string }
				).value
			);
			expect(agentRow).toMatchObject({ status: 'suspended', suspended: 'sponsor-left' });
		} finally {
			checkDb.close();
		}

		// 7. Live server kernel cache reflects stripped Vault membership immediately (reloadProjects via trust-record-snapshot).
		const snapshotResp = await kernelCall(ownerCookie, {
			command: 'trust-record-snapshot',
			input: {},
			scope: { workspace: 'acme' },
		});
		expect(snapshotResp.status, snapshotResp.body).toBe(200);
		const snap = JSON.parse(snapshotResp.body).result.data as {
			projects: Array<{ id: string; access: { mode: string; members?: string[] } }>;
		};
		expect(snap.projects.find((p) => p.id === vaultId)?.access).toEqual({
			mode: 'restricted',
			members: [oluId, cyId],
		});

		// 8. journal.jsonl is strictly append-only: every prior line is byte-for-byte unchanged, and no human actor.label was written.
		const afterJournalLines = readFileSync(journalPath, 'utf8').trim().split('\n');
		expect(afterJournalLines.slice(0, priorJournalLines.length)).toEqual(priorJournalLines);
		for (const line of afterJournalLines) {
			const parsed = JSON.parse(line) as { actor?: { kind?: string; label?: string } };
			if (parsed.actor?.kind === 'human') {
				expect(parsed.actor.label).toBeUndefined();
			}
		}
	});

	it('excludes restricted-project personal records from hosted account export (#3)', async () => {
		const oluId = ids['olu@acme.example'] as string;
		const cyId = ids['cy@acme.example'] as string;
		const cyCookie = await cookieFor('cy@acme.example');

		const oluOnlyResp = await kernelCall(ownerCookie, {
			command: 'project-create',
			input: { name: 'Olu Secret Only', access: { mode: 'restricted', members: [oluId] } },
			scope: { workspace: 'acme' },
		});
		expect(oluOnlyResp.status, oluOnlyResp.body).toBe(200);
		const oluOnlyId = JSON.parse(oluOnlyResp.body).result.data.id as string;

		const seedDb = new DatabaseSync(join(profile.data, KERNEL_DATABASE));
		try {
			seedDb
				.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)')
				.run(
					'settings',
					`loam.editor@${oluOnlyId}~${cyId}`,
					JSON.stringify({ id: `loam.editor@${oluOnlyId}~${cyId}`, value: { secretTab: true } })
				);
			seedDb.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)').run(
				'notification',
				'sntf_cy_secret_project',
				JSON.stringify({
					id: 'sntf_cy_secret_project',
					person: cyId,
					scope: { workspace: 'acme', project: oluOnlyId },
					title: 'Secret project notice',
				})
			);
		} finally {
			seedDb.close();
		}

		const exportResp = await request(`${BASE}api/auth/loam/account/export`, {
			headers: { ...SHELL(), cookie: cyCookie },
			body: '{}',
		});
		expect(exportResp.status, exportResp.body).toBe(200);
		expect(exportResp.body).not.toContain('sntf_cy_secret_project');
		expect(exportResp.body).not.toContain(`loam.editor@${oluOnlyId}~${cyId}`);
	});
});
