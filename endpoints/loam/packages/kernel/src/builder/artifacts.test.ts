/**
 * P7-A1 and step 4 unit tests (phase 7 specification, sections 3.7, 5, 6, 16, 19;
 * D193, D194, D212, D215, D219, D221):
 *
 * - `app-create`: base-32 id format and non-reuse, instance id derivation with collisions and
 *   reserved names, v5 starter files (with view and headless), undo while unversioned.
 * - `app-draft-write`: revision increments, `APP_REVISION_CONFLICT`, independent `draft`/`publication`
 *   state fields, undo restoring prior files, path rules, 224 KiB per-file / 200 files / 2 MiB
 *   draft limits (`APP_ARTIFACT_LIMIT`) and D215 `inputBytes` check (`APP_INPUT_TOO_LARGE`).
 * - `app-draft-read`: full and filtered path reads, D215 digest redaction in the journal, replay parity.
 * - `app-artifact-list`, `app-artifact-get`: filtering, no `files` on get, visibility & ownership
 *   (`APP_ARTIFACT_NOT_FOUND`, `APP_NOT_OWNER`).
 * - `app-artifact-delete`: `APP_ARTIFACT_INSTALLED` while an approved team version is live, cleanup
 *   of author namespaces and previews while keeping other people's installed copy data and team versions,
 *   destructive ask bound on the agent interface.
 * - `app-kit-list`: default allow-list (18 Violet elements first, no `autocomplete`, 16 plain tags)
 *   and injected `kitAllowList` seam for step 2's renderer allow-list.
 * - Taint (3.7): `app-draft-read`, `app-artifact-get` and `app-artifact-list` taint by `artifact:<id>`.
 * - D219 optional `artifact` input shape, D221 `isWorkerAppManifest` guard, exposure invariants.
 */

import { createHash } from 'node:crypto';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { oversizedInput } from '../apps/mounted.js';
import type { ResultLabelsV1 } from '../copilot/labels.js';
import { DESKTOP_MCP_COMMANDS } from '../inbound/index.js';
import { createKernel, createKernelParts } from '../kernel.js';
import { LIMIT_DEFAULTS } from '../limits.js';
import type { MembershipV1 } from '../scope/access.js';
import {
	createFixedEnvironment,
	createSeededRandom,
	createSteppingClock,
	replayKernel,
} from '../testing.js';
import type { TeamVersionV1 } from '../trust-records.js';
import { APP_CALLABLE_SHELL_COMMANDS_V3, type LoamKernel } from '../types.js';
import {
	type AppArtifactMetadataV1,
	type AppArtifactSummaryV1,
	type AppArtifactV1,
	ARTIFACT_ID_PATTERN,
	ARTIFACT_LIMITS,
	ARTIFACT_STORE_TABLE,
	ARTIFACT_TABLE,
	ARTIFACT_VERSION_TABLE,
	type ArtifactStoreRecordV1,
	artifactStoreRecordId,
	artifactVersionRecordId,
	BUILDER_BOUND_COMMANDS,
	BUILDER_UNBOUND_COMMANDS,
	deriveInstanceId,
	isWorkerAppManifest,
	type KitElementV1,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	sha256TextDigest,
} from './index.js';
import { TEAM_VERSION_TABLE } from './records.js';

const ADA = 'mock-user-ada@example.com';
const BEA = 'mock-user-bea@example.com';

/** A team version in this browser's copy (10.1), as a settle writes it: the server's record, never a local one. */
async function seedTeamCopy(
	store: MemoryAdapter,
	artifact: string,
	version: number,
	fields: Partial<TeamVersionV1> = {}
): Promise<TeamVersionV1> {
	const row: TeamVersionV1 = {
		id: `${artifact}/${version}`,
		workspace: 'personal',
		artifact,
		version,
		digest: `sha256-${version}`,
		changelog: 'Initial release',
		publishedBy: ADA,
		audience: 'team',
		approval: { state: 'approved', by: BEA, at: '2026-12-05T00:00:00.000Z' },
		at: '2026-12-05T00:00:00.000Z',
		instance: 'team-tool',
		title: 'Team Tool',
		grants: [],
		commands: [],
		sizes: { files: 1 },
		offeredAt: '2026-12-05T00:00:00.000Z',
		...fields,
	};
	await store.create(TEAM_VERSION_TABLE, row as never);
	return row;
}

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((k) => k.dispose()));
});

async function makeKernel(
	extra: {
		provider?: boolean;
		kitAllowList?: () => readonly KitElementV1[];
		store?: MemoryAdapter;
		journal?: MemoryJournalSink;
		signInEmail?: string | null;
	} = {}
) {
	const store = extra.store ?? new MemoryAdapter();
	const journal = extra.journal ?? new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	const clock = createSteppingClock(1_700_000_000_000);
	const random = createSeededRandom('artifacts-test');
	const identity: IdentityV1 = extra.provider
		? { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] }
		: { mode: 'local' };
	const membership: MembershipV1 | undefined = extra.provider
		? {
				mode: 'provider',
				members: new Map([
					[ADA, 'owner'],
					[BEA, 'member'],
				]),
				digest: 'd1',
			}
		: undefined;
	const kernel = await createKernel({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'test',
		clock,
		random,
		identity,
		...(membership ? { membership } : {}),
		...(extra.kitAllowList ? { kitAllowList: extra.kitAllowList } : {}),
	});
	kernels.push(kernel);
	if (extra.signInEmail !== null) {
		const email = extra.signInEmail ?? 'ada@example.com';
		const signed = await kernel.call('auth-sign-in', {
			method: 'credentials',
			email,
			password: 'x',
		});
		expect(signed.success, JSON.stringify(signed.error)).toBe(true);
	}
	return { kernel, store, journal, auth };
}

function must<T>(value: T | null | undefined, label = 'value'): T {
	if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
	return value;
}

describe('P7-A1: app artifacts, draft store and commands', () => {
	it('P7-A1: app-create derives ids, skips collisions and reserved names, writes starter files, and undoes while unversioned', async () => {
		const { kernel, store } = await makeKernel();

		// View app (default headless: false).
		const first = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Notes Sync',
			description: 'Syncs notes cleanly.',
		});
		expect(first.success, JSON.stringify(first.error)).toBe(true);
		const art = must(first.data, 'first.data').artifact;
		expect(art.id).toMatch(ARTIFACT_ID_PATTERN);
		expect(art.instance).toBe('notessync');
		expect(art.title).toBe('Notes Sync');
		expect(art.owner).toBe(ADA);
		expect(art.draft).toBe('editing');
		expect(art.publication).toBe('none');
		expect(art.revision).toBe(1);
		expect(art.check).toBeNull();
		expect(art.versions).toBe(0);
		expect(Object.keys(art.files).sort()).toEqual([
			'README.md',
			'loam-app.toml',
			'src/handlers.js',
			'src/view.js',
		]);
		expect(art.files['loam-app.toml']).toContain('manifest_version = 5');
		expect(art.files['loam-app.toml']).toContain('kind = "view"');
		expect(art.files['loam-app.toml']).toContain('runtime = "worker"');
		expect(art.files['loam-app.toml']).toContain('description = "Syncs notes cleanly."');
		expect(art.files['loam-app.toml']).toContain('path = "dist/view.js"');

		// Collision increments numeric suffix; headless omits src/view.js and [[ui.resources]].
		const second = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Notes Sync',
			headless: true,
		});
		expect(second.success).toBe(true);
		const secondArt = must(second.data, 'second.data').artifact;
		expect(secondArt.instance).toBe('notessync2');
		expect(secondArt.id).not.toBe(art.id);
		expect(Object.keys(secondArt.files).sort()).toEqual([
			'README.md',
			'loam-app.toml',
			'src/handlers.js',
		]);
		expect(secondArt.files['loam-app.toml']).not.toContain('ui.resources');
		expect(secondArt.files['loam-app.toml']).toMatch(/^description = ".+"$/m);

		// Reserved plugin names (shell, loam, app, document, afd, p) are skipped.
		const reserved = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Shell',
			headless: true,
		});
		expect(reserved.success).toBe(true);
		expect(must(reserved.data, 'reserved.data').artifact.instance).toBe('shell2');

		// Pure derivation handles non-letter starts and max-length truncation.
		expect(deriveInstanceId('123!!!', new Set())).toBe('app123');
		expect(deriveInstanceId('!!!', new Set())).toBe('app2');
		expect(deriveInstanceId('a'.repeat(40), new Set(['a'.repeat(32)]))).toBe(`${'a'.repeat(31)}2`);

		// Undo deletes an unversioned artifact.
		expect(second.undoCommand).toBe('app-artifact-delete');
		const undone = await kernel.call(
			must(second.undoCommand, 'second.undoCommand'),
			second.undoArgs
		);
		expect(undone.success, JSON.stringify(undone.error)).toBe(true);
		const afterUndo = await kernel.call('app-artifact-get', {
			artifact: secondArt.id,
		});
		expect(afterUndo.success).toBe(false);
		expect(afterUndo.error?.code).toBe('APP_ARTIFACT_NOT_FOUND');

		// Undo is refused once a version exists.
		const stored = must(await store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, art.id), 'stored');
		await store.update(ARTIFACT_TABLE, art.id, { ...stored, versions: 1 } as never);
		const refusedUndo = await kernel.call(
			must(first.undoCommand, 'first.undoCommand'),
			first.undoArgs
		);
		expect(refusedUndo.success).toBe(false);
		expect(refusedUndo.error?.code).toBe('VALIDATION_ERROR');
	});

	it('P7-A1: app-draft-write increments revisions, detects conflicts, keeps publication independent, and supports undo', async () => {
		const { kernel, store } = await makeKernel();
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Pantry',
			headless: true,
		});
		const createdArt = must(created.data, 'created.data').artifact;
		const id = createdArt.id;

		// Simulate a checked, self-published artifact to prove the two state fields stay independent (5.2). Its
		// `publication` is read from its versions (step 11's 10.1), so the self version is what makes it `self`.
		const seeded = must(await store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, id), 'seeded');
		await store.create(ARTIFACT_VERSION_TABLE, {
			id: artifactVersionRecordId(id, 1),
			workspace: 'personal',
			artifact: id,
			version: 1,
			digest: 'sha256-test',
			manifest: {},
			files: createdArt.files,
			bundles: { handlers: '// h' },
			changelog: 'Initial release',
			publishedBy: seeded.owner,
			audience: 'self',
			approval: { state: 'none' },
			at: '2026-12-05T00:00:00.000Z',
		} as never);
		await store.update(ARTIFACT_TABLE, id, {
			...seeded,
			draft: 'checked',
			publication: 'self',
			versions: 1,
			check: {
				ok: true,
				kind: 'view',
				refusals: [],
				warnings: [],
				exposure: {},
				bundles: { handlers: 120 },
			},
		} as never);

		// Write updates one file, adds a helper, and deletes README.md.
		const w1 = await kernel.call<{ revision: number }>('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: {
				'src/handlers.js': '// updated handlers\n',
				'src/helper.js': 'export const ok = true;\n',
				'README.md': null,
			},
		});
		expect(w1.success, JSON.stringify(w1.error)).toBe(true);
		expect(w1.data?.revision).toBe(2);

		// Draft returned to editing with check cleared; publication stays 'self'.
		const meta = await kernel.call<{ artifact: AppArtifactMetadataV1 }>('app-artifact-get', {
			artifact: id,
		});
		expect(meta.success).toBe(true);
		expect(meta.data?.artifact.draft).toBe('editing');
		expect(meta.data?.artifact.publication).toBe('self');
		expect(meta.data?.artifact.check).toBeNull();
		expect(meta.data?.artifact.revision).toBe(2);
		expect('files' in (meta.data?.artifact ?? {})).toBe(false);

		// Stale expectedRevision returns APP_REVISION_CONFLICT with currentRevision and suggestion.
		const conflict = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'src/handlers.js': '// stale' },
		});
		expect(conflict.success).toBe(false);
		expect(conflict.error?.code).toBe('APP_REVISION_CONFLICT');
		expect(conflict.error?.details).toMatchObject({ expectedRevision: 1, currentRevision: 2 });
		expect(conflict.error?.suggestion).toContain('app-draft-read');

		// Filtered app-draft-read returns only requested existing paths.
		const partial = await kernel.call<{ revision: number; files: Record<string, string> }>(
			'app-draft-read',
			{ artifact: id, paths: ['src/helper.js', 'README.md', 'does-not-exist.js'] }
		);
		expect(partial.success).toBe(true);
		expect(partial.data).toEqual({
			revision: 2,
			files: { 'src/helper.js': 'export const ok = true;\n' },
		});

		// Undo restores previous files (README.md back, src/helper.js gone, handlers restored).
		expect(w1.undoCommand).toBe('app-draft-write');
		const undone = await kernel.call<{ revision: number }>(
			must(w1.undoCommand, 'w1.undoCommand'),
			w1.undoArgs
		);
		expect(undone.success, JSON.stringify(undone.error)).toBe(true);
		expect(undone.data?.revision).toBe(3);

		const afterUndo = await kernel.call<{ revision: number; files: Record<string, string> }>(
			'app-draft-read',
			{ artifact: id }
		);
		expect(afterUndo.data?.files).toEqual(createdArt.files);
	});

	it('P7-A1: enforces 224 KiB per-file, 200-file, 2 MiB draft limits, path rules, and D215 APP_INPUT_TOO_LARGE', async () => {
		const { kernel } = await makeKernel();
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Limits Test',
			headless: true,
		});
		const id = must(created.data, 'created.data').artifact.id;

		// Forbidden paths: dist/, .., leading slash, backslash, NUL byte.
		for (const badPath of ['dist/handlers.js', '../secret.js', '/abs.js', 'src\\a.js']) {
			const res = await kernel.call('app-draft-write', {
				artifact: id,
				expectedRevision: 1,
				files: { [badPath]: 'x' },
			});
			expect(res.success, badPath).toBe(false);
			expect(res.error?.code, badPath).toBe('VALIDATION_ERROR');
		}
		const nulRes = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'src/bin.js': 'abc\0def' },
		});
		expect(nulRes.success).toBe(false);
		expect(nulRes.error?.code).toBe('VALIDATION_ERROR');

		// Per-file limit (D215: 224 KiB = 229,376 bytes).
		const overFile = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'src/big.js': 'a'.repeat(ARTIFACT_LIMITS.maxFileBytes + 1) },
		});
		expect(overFile.success).toBe(false);
		expect(overFile.error?.code).toBe('APP_ARTIFACT_LIMIT');
		expect(overFile.error?.details).toMatchObject({
			limit: 'fileBytes',
			max: ARTIFACT_LIMITS.maxFileBytes,
		});
		expect(overFile.error?.suggestion).toContain('app-draft-write');

		// D215 APP_INPUT_TOO_LARGE: a 200 KiB file of quotes is under 224 KiB UTF-8,
		// but JSON escaping doubles each quote to ~400 KiB > inputBytes (262,144).
		const quotes = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'src/quotes.js': '"'.repeat(200 * 1024) },
		});
		expect(quotes.success).toBe(false);
		expect(quotes.error?.code).toBe('APP_INPUT_TOO_LARGE');
		expect(quotes.error?.details).toMatchObject({
			limit: 'inputBytes',
			max: LIMIT_DEFAULTS.inputBytes,
		});
		expect(quotes.error?.suggestion).toContain('Split');

		// Two 150 KiB files in one call (each < 224 KiB, combined > 262,144) also returns APP_INPUT_TOO_LARGE.
		const twoFiles = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: {
				'src/a.js': 'a'.repeat(150 * 1024),
				'src/b.js': 'b'.repeat(150 * 1024),
			},
		});
		expect(twoFiles.success).toBe(false);
		expect(twoFiles.error?.code).toBe('APP_INPUT_TOO_LARGE');

		// 200-file limit: starter has 3 files, adding 198 would make 201 -> APP_ARTIFACT_LIMIT.
		const tooMany: Record<string, string> = {};
		for (let i = 0; i < 198; i++) tooMany[`src/f${i}.js`] = 'x';
		const overCount = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: tooMany,
		});
		expect(overCount.success).toBe(false);
		expect(overCount.error?.code).toBe('APP_ARTIFACT_LIMIT');
		expect(overCount.error?.details).toMatchObject({
			limit: 'files',
			max: ARTIFACT_LIMITS.maxFiles,
		});

		// 2 MiB total draft limit: write 10 chunks of 200 KiB (2,048,000 bytes), then 100 KiB tips over 2 MiB.
		let rev = 1;
		const chunk = 'x'.repeat(200 * 1024);
		for (let i = 0; i < 10; i++) {
			const w = await kernel.call<{ revision: number }>('app-draft-write', {
				artifact: id,
				expectedRevision: rev,
				files: { [`src/c${i}.js`]: chunk },
			});
			expect(w.success, JSON.stringify(w.error)).toBe(true);
			rev = must(w.data, 'w.data').revision;
		}
		const overDraft = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: rev,
			files: { 'src/overflow.js': 'x'.repeat(100 * 1024) },
		});
		expect(overDraft.success).toBe(false);
		expect(overDraft.error?.code).toBe('APP_ARTIFACT_LIMIT');
		expect(overDraft.error?.details).toMatchObject({
			limit: 'draftBytes',
			max: ARTIFACT_LIMITS.maxDraftBytes,
		});
	});

	it('P7-A1: app-artifact-delete refuses live team versions (APP_ARTIFACT_INSTALLED), cleans author namespaces and previews, and keeps other installers data', async () => {
		const { kernel, store } = await makeKernel({ provider: true, signInEmail: 'ada@example.com' });
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Team Tool',
			headless: true,
		});
		const createdArt = must(created.data, 'created.data').artifact;
		const id = createdArt.id;

		// Seed a self version, its approved team version in the copy, and store records for Ada (installed + preview)
		// and Bea (installed). A team version is the server's, read from the copy (step 11's 10.1).
		const selfVer: StoredAppVersionV1 = {
			id: artifactVersionRecordId(id, 1),
			workspace: 'personal',
			artifact: id,
			version: 1,
			digest: 'sha256-test',
			manifest: {},
			files: createdArt.files,
			bundles: { handlers: '// h' },
			changelog: 'Initial release',
			publishedBy: ADA,
			audience: 'self',
			approval: { state: 'none' },
			at: '2026-12-05T00:00:00.000Z',
		};
		await store.create(ARTIFACT_VERSION_TABLE, selfVer as never);
		const teamVer = await seedTeamCopy(store, id, 1);

		const makeStoreRow = (
			person: string,
			copy: 'installed' | 'preview',
			key: string
		): ArtifactStoreRecordV1 => ({
			id: artifactStoreRecordId({
				workspace: 'personal',
				artifact: id,
				person,
				copy,
				scopeKey: 'w',
				key,
			}),
			workspace: 'personal',
			artifact: id,
			person,
			copy,
			scopeKey: 'w',
			key,
			value: `${person}:${copy}`,
			updatedAt: 1,
		});
		const adaInstalled = makeStoreRow(ADA, 'installed', 'items');
		const adaPreview = makeStoreRow(ADA, 'preview', 'items');
		const beaInstalled = makeStoreRow(BEA, 'installed', 'items');
		const beaPreview = makeStoreRow(BEA, 'preview', 'items');
		for (const row of [adaInstalled, adaPreview, beaInstalled, beaPreview]) {
			await store.create(ARTIFACT_STORE_TABLE, row as never);
		}

		// Delete is refused while an approved, non-revoked team version exists.
		const refused = await kernel.call('app-artifact-delete', { artifact: id });
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe('APP_ARTIFACT_INSTALLED');
		expect(refused.error?.suggestion).toContain('app-revoke');

		// Once the team version is revoked, delete succeeds.
		await store.update(TEAM_VERSION_TABLE, teamVer.id, {
			...teamVer,
			revoked: { by: ADA, at: '2026-12-05T01:00:00.000Z', reason: 'Retired' },
		} as never);

		const deleted = await kernel.call('app-artifact-delete', { artifact: id });
		expect(deleted.success, JSON.stringify(deleted.error)).toBe(true);

		// Artifact and self version are gone; the copy's team version is the server's and stays.
		expect(await store.get(ARTIFACT_TABLE, id)).toBeNull();
		expect(await store.get(ARTIFACT_VERSION_TABLE, selfVer.id)).toBeNull();
		expect(await store.get(TEAM_VERSION_TABLE, teamVer.id)).not.toBeNull();

		// Author's namespaces and all previews are gone; Bea's installed copy data stays!
		expect(await store.get(ARTIFACT_STORE_TABLE, adaInstalled.id)).toBeNull();
		expect(await store.get(ARTIFACT_STORE_TABLE, adaPreview.id)).toBeNull();
		expect(await store.get(ARTIFACT_STORE_TABLE, beaPreview.id)).toBeNull();
		expect(await store.get<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE, beaInstalled.id)).toEqual(
			beaInstalled
		);
	});

	it('P7-A1: visibility and ownership: each person sees only their own local artifacts, an owner too (step 11, 10.1)', async () => {
		const store = new MemoryAdapter();
		const { kernel: beaKernel } = await makeKernel({
			provider: true,
			store,
			signInEmail: 'bea@example.com',
		});
		const beaArt = await beaKernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Bea Draft',
			headless: true,
		});
		expect(beaArt.success).toBe(true);
		const beaId = must(beaArt.data, 'beaArt.data').artifact.id;

		const { kernel: adaKernel } = await makeKernel({
			provider: true,
			store,
			signInEmail: 'ada@example.com',
		});
		const adaArt = await adaKernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Ada Private',
			headless: true,
		});
		expect(adaArt.success).toBe(true);
		const adaId = must(adaArt.data, 'adaArt.data').artifact.id;

		// Ada, the workspace owner, sees none of Bea's local record: each read answers it as a missing one.
		const adaAll = await adaKernel.call<{ artifacts: AppArtifactSummaryV1[] }>(
			'app-artifact-list',
			{ owner: 'all' }
		);
		expect(adaAll.data?.artifacts.map((a) => a.id)).toEqual([adaId]);
		for (const [command, input] of [
			['app-artifact-get', { artifact: beaId }],
			['app-draft-read', { artifact: beaId }],
			['app-draft-write', { artifact: beaId, expectedRevision: 1, files: { 'README.md': 'x' } }],
			['app-artifact-delete', { artifact: beaId }],
			['app-version-list', { artifact: beaId }],
		] as const) {
			expect((await adaKernel.call(command, input)).error?.code, command).toBe(
				'APP_ARTIFACT_NOT_FOUND'
			);
		}

		// Bea, a member, does not see Ada's either.
		const beaAll = await beaKernel.call<{ artifacts: AppArtifactSummaryV1[] }>(
			'app-artifact-list',
			{ owner: 'all' }
		);
		expect(beaAll.data?.artifacts.map((a) => a.id)).toEqual([beaId]);
		expect((await beaKernel.call('app-artifact-get', { artifact: adaId })).error?.code).toBe(
			'APP_ARTIFACT_NOT_FOUND'
		);

		// Even with Ada's version approved for the team in the copy, Bea's local reads still miss Ada's artifact:
		// another person's team versions are read from the copy alone (`app-team-list`, `app-version-files`).
		await seedTeamCopy(store, adaId, 1);
		const beaTeam = await beaKernel.call<{ artifacts: AppArtifactSummaryV1[] }>(
			'app-artifact-list',
			{ publication: 'team' }
		);
		expect(beaTeam.data?.artifacts).toEqual([]);
		expect((await beaKernel.call('app-draft-read', { artifact: adaId })).error?.code).toBe(
			'APP_ARTIFACT_NOT_FOUND'
		);
		// Ada's own artifact reads its publication from that copy.
		const adaTeam = await adaKernel.call<{ artifacts: AppArtifactSummaryV1[] }>(
			'app-artifact-list',
			{ publication: 'team' }
		);
		expect(adaTeam.data?.artifacts.map((a) => a.id)).toEqual([adaId]);
	});

	it('P7-A1: D215 redacts app-draft-read content to digests in the journal and replays cleanly', async () => {
		const { kernel, journal } = await makeKernel();
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Journaled',
			headless: true,
		});
		const id = must(created.data, 'created.data').artifact.id;
		const secretLine = 'SUPER_SECRET_DRAFT_MARKER_9911';
		const wrote = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'src/handlers.js': `// ${secretLine}\n` },
		});
		expect(wrote.success).toBe(true);

		const read = await kernel.call<{ revision: number; files: Record<string, string> }>(
			'app-draft-read',
			{ artifact: id, paths: ['src/handlers.js'] }
		);
		expect(read.success).toBe(true);
		expect(read.data?.files['src/handlers.js']).toBe(`// ${secretLine}\n`);

		const entries = await journal.read();
		const readEntry = entries.find((e) => e.command === 'app-draft-read');
		expect(readEntry).toBeDefined();
		expect(JSON.stringify(readEntry)).not.toContain(secretLine);
		expect(readEntry?.result.data).toEqual({
			revision: 2,
			files: {
				'src/handlers.js': sha256TextDigest(`// ${secretLine}\n`),
			},
		});

		// Full journal replays with zero divergence.
		const replayed = await replayKernel(entries);
		expect(replayed.report.diverged).toBe(false);
	});

	it('P7-A1: taint (3.7), autonomy defaults (section 6), D219 input shapes, D221 guard and exposure', async () => {
		const { kernel } = await makeKernel();

		// Agent interface: app-create and app-draft-write default to act; app-artifact-delete is destructive (ask).
		const agentCreated = await kernel.agent.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Agent App',
			headless: true,
		});
		expect(agentCreated.success, JSON.stringify(agentCreated.error)).toBe(true);
		const id = must(agentCreated.data, 'agentCreated.data').artifact.id;

		const agentWrite = await kernel.agent.call<{ revision: number }>('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'README.md': '# Updated by agent\n' },
		});
		expect(agentWrite.success, JSON.stringify(agentWrite.error)).toBe(true);
		expect(agentWrite.data?.revision).toBe(2);

		const agentDelete = await kernel.agent.call('app-artifact-delete', { artifact: id });
		expect(agentDelete.success).toBe(false);
		expect(agentDelete.error?.code).toBe('CONFIRMATION_PENDING');

		// Taint (3.7): app-draft-read, app-artifact-get and app-artifact-list taint by artifact:<id>.
		const seen: Record<string, ResultLabelsV1 | undefined> = {};
		await kernel.agent.call(
			'app-draft-read',
			{ artifact: id },
			{ onLabels: (l) => (seen.read = l) }
		);
		await kernel.agent.call(
			'app-artifact-get',
			{ artifact: id },
			{ onLabels: (l) => (seen.get = l) }
		);
		await kernel.agent.call('app-artifact-list', {}, { onLabels: (l) => (seen.list = l) });
		await kernel.agent.call('app-kit-list', {}, { onLabels: (l) => (seen.kit = l) });

		for (const key of ['read', 'get', 'list'] as const) {
			expect(seen[key]?.mode, key).toBe('whole');
			expect(seen[key]?.sources, key).toContain(`artifact:${id}`);
		}
		expect(seen.kit?.mode).toBe('trusted');
		expect(seen.kit?.sources).toEqual([]);

		// D219: bound commands accept omitted artifact in schema and return VALIDATION_ERROR unbound.
		expect(BUILDER_BOUND_COMMANDS).toContain('app-draft-read');
		expect(BUILDER_BOUND_COMMANDS).toContain('app-draft-write');
		expect(BUILDER_BOUND_COMMANDS).toContain('app-artifact-get');
		expect(BUILDER_BOUND_COMMANDS).toContain('app-artifact-delete');
		expect(BUILDER_UNBOUND_COMMANDS).toContain('app-create');
		expect(BUILDER_UNBOUND_COMMANDS).toContain('app-artifact-list');
		expect(BUILDER_UNBOUND_COMMANDS).toContain('app-kit-list');

		for (const [cmd, input] of [
			['app-artifact-get', {}],
			['app-draft-read', {}],
			['app-draft-write', { expectedRevision: 1, files: {} }],
			['app-artifact-delete', {}],
		] as const) {
			const res = await kernel.call(cmd, input);
			expect(res.success, cmd).toBe(false);
			expect(res.error?.code, cmd).toBe('VALIDATION_ERROR');
			expect(res.error?.suggestion, cmd).toContain('app-artifact-list');
		}

		// D221: only manifest_version 5 + kind "view" + runtime "worker" is admitted as a worker app.
		expect(
			isWorkerAppManifest({
				manifest_version: 5,
				plugin: { kind: 'view' },
				view: { runtime: 'worker' },
			})
		).toBe(true);
		expect(
			isWorkerAppManifest({
				manifest_version: 5,
				plugin: { kind: 'native' },
				view: { runtime: 'worker' },
			})
		).toBe(false);
		expect(
			isWorkerAppManifest({
				manifest_version: 5,
				plugin: { kind: 'view' },
				view: { runtime: 'frame' },
			})
		).toBe(false);
		expect(
			isWorkerAppManifest({
				manifest_version: 4,
				plugin: { kind: 'view' },
				view: { runtime: 'worker' },
			})
		).toBe(false);

		// Exposure: none of the 7 builder commands are in DESKTOP_MCP_COMMANDS or APP_CALLABLE_SHELL_COMMANDS_V3.
		const step4 = [
			'app-create',
			'app-artifact-list',
			'app-artifact-get',
			'app-draft-read',
			'app-draft-write',
			'app-artifact-delete',
			'app-kit-list',
		];
		for (const name of step4) {
			expect(DESKTOP_MCP_COMMANDS).not.toContain(name);
			expect(APP_CALLABLE_SHELL_COMMANDS_V3).not.toContain(name);
		}
	});

	it('P7-A1: wrapped notification-act app-draft-read redacts journal and replays without divergence', async () => {
		const { kernel, journal } = await makeKernel();
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Wrapped Read',
			headless: true,
		});
		const id = must(created.data, 'created.data').artifact.id;
		const secret = 'WRAPPED_DRAFT_SECRET_7741';
		const wrote = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'src/handlers.js': `// ${secret}\n` },
		});
		expect(wrote.success, JSON.stringify(wrote.error)).toBe(true);

		const pushed = await kernel.call<{ notification: { id: string } }>('notification-push', {
			title: 'Read draft',
			action: {
				command: 'app-draft-read',
				label: 'Read draft',
				input: { artifact: id, paths: ['src/handlers.js'] },
			},
		});
		expect(pushed.success, JSON.stringify(pushed.error)).toBe(true);
		const notification = must(pushed.data, 'pushed.data').notification.id;

		const acted = await kernel.call<{
			state: string;
			result?: { revision: number; files: Record<string, string> };
		}>('notification-act', { notification });
		expect(acted.success, JSON.stringify(acted.error)).toBe(true);
		expect(acted.data?.result?.files['src/handlers.js']).toBe(`// ${secret}\n`);

		const entries = await journal.read();
		const actEntry = entries.find((e) => e.command === 'notification-act');
		expect(actEntry).toBeDefined();
		expect(JSON.stringify(actEntry)).not.toContain(secret);
		expect((actEntry?.result.data as { result?: unknown } | undefined)?.result).toEqual({
			revision: 2,
			files: { 'src/handlers.js': sha256TextDigest(`// ${secret}\n`) },
		});

		const replayed = await replayKernel(entries);
		expect(replayed.report.diverged, JSON.stringify(replayed.report)).toBe(false);
	});

	it('P7-A1: registered expose flags keep mcp/cli on reads and mcpOptions excludes builder mutations', async () => {
		const store = new MemoryAdapter();
		const auth = new MockAuthAdapter();
		const journal = new MemoryJournalSink();
		const parts = await createKernelParts({
			store,
			storeKind: 'memory',
			journal,
			host: 'test',
			auth,
			environment: createFixedEnvironment(),
			clock: createSteppingClock(1_700_000_000_000),
			random: createSeededRandom('expose-test'),
		});
		kernels.push(parts.kernel);
		await parts.kernel.call('app-kit-list', {});

		const mcpDefs = new Map((parts.mcpOptions()?.commands ?? []).map((c) => [c.name, c]));
		for (const readName of [
			'app-artifact-list',
			'app-artifact-get',
			'app-draft-read',
			'app-kit-list',
		]) {
			const def = must(mcpDefs.get(readName), readName);
			expect(def.expose, readName).toMatchObject({
				palette: true,
				agent: true,
				mcp: true,
				cli: true,
			});
		}
		for (const writeName of ['app-create', 'app-draft-write', 'app-artifact-delete']) {
			expect(mcpDefs.has(writeName), `${writeName} must not be in mcpOptions()`).toBe(false);
		}
		const paletteNames = new Set(parts.kernel.listCommands().map((c) => c.name));
		const agentNames = new Set(parts.kernel.agent.listCommands().map((c) => c.name));
		for (const name of [
			'app-create',
			'app-artifact-list',
			'app-artifact-get',
			'app-draft-read',
			'app-draft-write',
			'app-artifact-delete',
			'app-kit-list',
		]) {
			expect(paletteNames.has(name), `${name} on palette`).toBe(true);
			expect(agentNames.has(name), `${name} on agent`).toBe(true);
		}
	});

	it('P7-A1: agent preflight refuses invalid, unowned or live-team artifact mutations without raising a confirmation', async () => {
		const store = new MemoryAdapter();
		const { kernel: beaKernel } = await makeKernel({
			provider: true,
			store,
			signInEmail: 'bea@example.com',
		});
		const beaCreated = await beaKernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Bea Owned',
			headless: true,
		});
		const beaId = must(beaCreated.data, 'beaCreated.data').artifact.id;

		const { kernel: adaKernel } = await makeKernel({
			provider: true,
			store,
			signInEmail: 'ada@example.com',
		});
		const adaCreated = await adaKernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Ada Live Team',
			headless: true,
		});
		const adaId = must(adaCreated.data, 'adaCreated.data').artifact.id;
		await seedTeamCopy(store, adaId, 1);

		// Omitted artifact on destructive app-artifact-delete -> VALIDATION_ERROR, never CONFIRMATION_PENDING.
		const omitted = await adaKernel.agent.call('app-artifact-delete', {});
		expect(omitted.error?.code).toBe('VALIDATION_ERROR');

		// Nonexistent artifact -> APP_ARTIFACT_NOT_FOUND.
		const missing = await adaKernel.agent.call('app-artifact-delete', {
			artifact: 'art_zzzzzzzzzzzzzzzzzzzz',
		});
		expect(missing.error?.code).toBe('APP_ARTIFACT_NOT_FOUND');

		// Another person's artifact, which even an owner's local reads answer as missing (step 11's 10.1).
		const unowned = await adaKernel.agent.call('app-artifact-delete', { artifact: beaId });
		expect(unowned.error?.code).toBe('APP_ARTIFACT_NOT_FOUND');

		// Live team version -> APP_ARTIFACT_INSTALLED.
		const liveTeam = await adaKernel.agent.call('app-artifact-delete', { artifact: adaId });
		expect(liveTeam.error?.code).toBe('APP_ARTIFACT_INSTALLED');

		// Zero confirmation notifications were raised by any of those refused provider calls.
		const notices = await adaKernel.call<{ notifications: Array<{ kind: string }> }>(
			'notification-list',
			{}
		);
		expect(notices.data?.notifications.filter((n) => n.kind === 'confirmation')).toHaveLength(0);

		// On a local kernel, lower app-draft-write to ask; stale revision refuses immediately with APP_REVISION_CONFLICT.
		const { kernel: localKernel } = await makeKernel({ provider: false });
		const localCreated = await localKernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Local Ask',
			headless: true,
		});
		const localId = must(localCreated.data, 'localCreated.data').artifact.id;
		const lowered = await localKernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'app-draft-write',
			mode: 'ask',
		});
		expect(lowered.success, JSON.stringify(lowered.error)).toBe(true);
		const stale = await localKernel.agent.call('app-draft-write', {
			artifact: localId,
			expectedRevision: 99,
			files: { 'README.md': 'stale' },
		});
		expect(stale.error?.code).toBe('APP_REVISION_CONFLICT');
		const localNotices = await localKernel.call<{ notifications: Array<{ kind: string }> }>(
			'notification-list',
			{}
		);
		expect(localNotices.data?.notifications.filter((n) => n.kind === 'confirmation')).toHaveLength(
			0
		);
	});

	it('P7-A1: onlyUnversioned delete refuses when version rows exist despite stale row.versions', async () => {
		const { kernel, store } = await makeKernel();
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Stale Count',
			headless: true,
		});
		const createdArt = must(created.data, 'created.data').artifact;
		const id = createdArt.id;

		// Seed a version row while leaving row.versions = 0.
		const ver: StoredAppVersionV1 = {
			id: artifactVersionRecordId(id, 1),
			workspace: 'personal',
			artifact: id,
			version: 1,
			digest: 'sha256-test',
			manifest: {},
			files: createdArt.files,
			bundles: { handlers: '// h' },
			changelog: 'v1',
			publishedBy: ADA,
			audience: 'self',
			approval: { state: 'none' },
			at: '2026-12-06T00:00:00.000Z',
		};
		await store.create(ARTIFACT_VERSION_TABLE, ver as never);

		const res = await kernel.call('app-artifact-delete', {
			artifact: id,
			onlyUnversioned: true,
		});
		expect(res.success).toBe(false);
		expect(res.error?.code).toBe('VALIDATION_ERROR');
		expect(await store.get(ARTIFACT_TABLE, id)).not.toBeNull();
	});

	it('P7-A1: oversized app-draft-write over journalEntryBytes stays replayable without truncation', async () => {
		const { kernel, journal } = await makeKernel();
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Huge Write',
			headless: true,
		});
		const id = must(created.data, 'created.data').artifact.id;

		// > 1 MiB (exceeds default journalEntryBytes = 1,048,576).
		const huge = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'src/huge.js': 'x'.repeat(1_200_000) },
		});
		expect(huge.success).toBe(false);
		expect(huge.error?.code).toBe('APP_ARTIFACT_LIMIT');

		// Subsequent valid write still works and replays cleanly.
		const after = await kernel.call<{ revision: number }>('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'README.md': '# Small follow-up\n' },
		});
		expect(after.success, JSON.stringify(after.error)).toBe(true);

		const entries = await journal.read();
		const hugeEntry = entries.find(
			(e) => e.command === 'app-draft-write' && e.result.success === false
		);
		expect(hugeEntry).toBeDefined();
		expect((hugeEntry as unknown as { unreplayable?: boolean }).unreplayable).toBeUndefined();
		expect(JSON.stringify(hugeEntry)).not.toContain('x'.repeat(1000));

		const replayed = await replayKernel(entries);
		expect(replayed.report.diverged, JSON.stringify(replayed.report)).toBe(false);
	});

	it('P7-A1: app-create refuses control characters, DEL and unpaired surrogates in title and description', async () => {
		const { kernel } = await makeKernel();
		for (const badTitle of ['App\x7fName', 'App\x00Name', 'App\nName', 'App\uD800Name']) {
			const res = await kernel.call('app-create', { title: badTitle, headless: true });
			expect(res.success, JSON.stringify(badTitle)).toBe(false);
			expect(res.error?.code, JSON.stringify(badTitle)).toBe('VALIDATION_ERROR');
			expect(res.error?.suggestion).toBeTruthy();
		}
		for (const badDesc of ['Desc\x7f', 'Desc\x00', 'Desc\uDC00']) {
			const res = await kernel.call('app-create', {
				title: 'Clean Title',
				description: badDesc,
				headless: true,
			});
			expect(res.success, JSON.stringify(badDesc)).toBe(false);
			expect(res.error?.code, JSON.stringify(badDesc)).toBe('VALIDATION_ERROR');
		}
	});

	it('P7-A1: sha256TextDigest matches node:crypto across boundaries and copilot session records artifact taint', async () => {
		expect(sha256TextDigest('')).toEqual({
			digest: 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
			bytes: 0,
		});
		const vectors = [
			'',
			'abc',
			'a'.repeat(55),
			'a'.repeat(56),
			'a'.repeat(63),
			'a'.repeat(64),
			'a'.repeat(65),
			'héllo 🌍 日本語\n',
		];
		for (const text of vectors) {
			const expected = `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`;
			expect(sha256TextDigest(text)).toEqual({
				digest: expected,
				bytes: Buffer.byteLength(text, 'utf8'),
			});
		}

		// Real copilot session taint row recorded when the copilot executes app-draft-read with its trace.
		const parts = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			host: 'test',
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			clock: createSteppingClock(1_700_000_000_000),
			random: createSeededRandom('taint-session'),
		});
		kernels.push(parts.kernel);
		await parts.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'x',
		});
		const created = await parts.kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Tainted Session',
			headless: true,
		});
		const id = must(created.data, 'created.data').artifact.id;
		const started = await parts.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		const sessionId = must(started.data, 'started.data').session.id;

		const read = await parts.registries.agent.execute('app-draft-read', { artifact: id }, {
			interface: 'agent',
			actor: { kind: 'agent', id: 'copilot', onBehalfOf: ADA },
			trace: { session: sessionId, turn: 1, call: 'c1' },
		} as never);
		expect(read.success, JSON.stringify(read.error)).toBe(true);

		const got = await parts.kernel.call<{ session: { taint: Array<{ source: string }> } }>(
			'copilot-session-get',
			{ session: sessionId }
		);
		expect(got.success, JSON.stringify(got.error)).toBe(true);
		expect(got.data?.session.taint.map((t) => t.source)).toContain(`artifact:${id}`);
	});

	it('P7-A1: two kernels sharing one store serialize concurrent writes and creates', async () => {
		const backing = new MemoryAdapter();
		// Yield on get/list so two unserialized kernels would interleave between read and write.
		const origGet = backing.get.bind(backing);
		const origList = backing.list.bind(backing);
		const yieldTick = () => new Promise<void>((r) => setTimeout(r, 10));
		backing.get = (async <T>(table: string, id: string) => {
			const res = await origGet<T>(table, id);
			await yieldTick();
			return res;
		}) as typeof backing.get;
		backing.list = (async <T>(table: string, params?: Parameters<typeof origList>[1]) => {
			const res = await origList<T>(table, params);
			await yieldTick();
			return res;
		}) as typeof backing.list;

		const { kernel: k1 } = await makeKernel({ store: backing });
		const { kernel: k2 } = await makeKernel({ store: backing });

		// Race two app-create calls with the same title across two kernels.
		const [c1, c2] = await Promise.all([
			k1.call<{ artifact: AppArtifactV1 }>('app-create', { title: 'Race', headless: true }),
			k2.call<{ artifact: AppArtifactV1 }>('app-create', { title: 'Race', headless: true }),
		]);
		expect(c1.success, JSON.stringify(c1.error)).toBe(true);
		expect(c2.success, JSON.stringify(c2.error)).toBe(true);
		expect([must(c1.data).artifact.instance, must(c2.data).artifact.instance].sort()).toEqual([
			'race',
			'race2',
		]);

		// Race two app-draft-write calls at expectedRevision 1 across two kernels: exactly one wins.
		const targetId = must(c1.data).artifact.id;
		const [w1, w2] = await Promise.all([
			k1.call<{ revision: number }>('app-draft-write', {
				artifact: targetId,
				expectedRevision: 1,
				files: { 'README.md': '# From K1\n' },
			}),
			k2.call<{ revision: number }>('app-draft-write', {
				artifact: targetId,
				expectedRevision: 1,
				files: { 'README.md': '# From K2\n' },
			}),
		]);
		const results = [w1, w2];
		const wins = results.filter((r) => r.success);
		const conflicts = results.filter((r) => !r.success);
		expect(wins).toHaveLength(1);
		expect(wins[0]?.data?.revision).toBe(2);
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]?.error?.code).toBe('APP_REVISION_CONFLICT');
		expect(conflicts[0]?.error?.details).toMatchObject({ currentRevision: 2 });
	});

	it('P7-A1: local mode keeps drafts private between two people on one store', async () => {
		const store = new MemoryAdapter();
		const { kernel: beaKernel } = await makeKernel({
			provider: false,
			store,
			signInEmail: 'bea@example.com',
		});
		const beaArt = await beaKernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Bea Local Private',
			headless: true,
		});
		expect(beaArt.success, JSON.stringify(beaArt.error)).toBe(true);
		const beaId = must(beaArt.data, 'beaArt.data').artifact.id;

		const { kernel: adaKernel } = await makeKernel({
			provider: false,
			store,
			signInEmail: 'ada@example.com',
		});
		const adaList = await adaKernel.call<{ artifacts: AppArtifactSummaryV1[] }>(
			'app-artifact-list',
			{ owner: 'all' }
		);
		expect(adaList.success).toBe(true);
		expect(adaList.data?.artifacts).toEqual([]);
		const adaGet = await adaKernel.call('app-artifact-get', { artifact: beaId });
		expect(adaGet.success).toBe(false);
		expect(adaGet.error?.code).toBe('APP_ARTIFACT_NOT_FOUND');
	});

	it('P7-A1: invalid artifact ids like dot segments return VALIDATION_ERROR instead of throwing', async () => {
		const { kernel } = await makeKernel();
		for (const badId of ['..', '.', 'not-an-artifact-id', 'art_short']) {
			const g = await kernel.call('app-artifact-get', { artifact: badId });
			expect(g.success, badId).toBe(false);
			expect(g.error?.code, badId).toBe('VALIDATION_ERROR');
			const r = await kernel.call('app-draft-read', { artifact: badId });
			expect(r.error?.code, badId).toBe('VALIDATION_ERROR');
			const w = await kernel.call('app-draft-write', {
				artifact: badId,
				expectedRevision: 1,
				files: {},
			});
			expect(w.error?.code, badId).toBe('VALIDATION_ERROR');
			const d = await kernel.call('app-artifact-delete', { artifact: badId });
			expect(d.error?.code, badId).toBe('VALIDATION_ERROR');
		}
	});

	it('P7-A1: oversized app-draft-write with stale revision stays replayable without truncation', async () => {
		const { kernel, journal } = await makeKernel();
		const created = await kernel.call<{ artifact: AppArtifactV1 }>('app-create', {
			title: 'Huge Stale',
			headless: true,
		});
		const id = must(created.data, 'created.data').artifact.id;

		// > 1 MiB write hitting APP_REVISION_CONFLICT (early refusal path) must still strip input and stay replayable.
		const hugeStale = await kernel.call('app-draft-write', {
			artifact: id,
			expectedRevision: 99,
			files: { 'src/huge.js': 'y'.repeat(1_200_000) },
		});
		expect(hugeStale.success).toBe(false);
		expect(hugeStale.error?.code).toBe('APP_REVISION_CONFLICT');

		const after = await kernel.call<{ revision: number }>('app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'README.md': '# After stale\n' },
		});
		expect(after.success, JSON.stringify(after.error)).toBe(true);

		const entries = await journal.read();
		const staleEntry = entries.find(
			(e) => e.command === 'app-draft-write' && e.result.success === false
		);
		expect(staleEntry).toBeDefined();
		expect((staleEntry as unknown as { unreplayable?: boolean }).unreplayable).toBeUndefined();
		expect(staleEntry?.input).toEqual({ artifact: id });

		const replayed = await replayKernel(entries);
		expect(replayed.report.diverged, JSON.stringify(replayed.report)).toBe(false);
	});

	it('P7-A1: oversizedInput preserves artifact id alongside document id', () => {
		expect(
			oversizedInput({ artifact: 'art_aaaaaaaaaaaaaaaaaaaa', files: { 'a.js': 'x' } })
		).toEqual({ artifact: 'art_aaaaaaaaaaaaaaaaaaaa' });
		expect(oversizedInput({ document: 'doc-1', artifact: 'art_aaaaaaaaaaaaaaaaaaaa' })).toEqual({
			document: 'doc-1',
			artifact: 'art_aaaaaaaaaaaaaaaaaaaa',
		});
	});

	it('P7-A1: agent preflight refuses invalid app-create title when lowered to ask without raising a confirmation', async () => {
		const { kernel } = await makeKernel({ provider: false });
		const lowered = await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'app-create',
			mode: 'ask',
		});
		expect(lowered.success, JSON.stringify(lowered.error)).toBe(true);

		const whitespace = await kernel.agent.call('app-create', { title: '   ', headless: true });
		expect(whitespace.error?.code).toBe('VALIDATION_ERROR');

		const delChar = await kernel.agent.call('app-create', {
			title: 'Bad\x7fTitle',
			headless: true,
		});
		expect(delChar.error?.code).toBe('VALIDATION_ERROR');

		const notices = await kernel.call<{ notifications: Array<{ kind: string }> }>(
			'notification-list',
			{}
		);
		expect(notices.data?.notifications.filter((n) => n.kind === 'confirmation')).toHaveLength(0);
	});
});

describe('app-kit-list allow-list and injection seam', () => {
	it('returns the 18 Violet elements first (without autocomplete) and 16 plain HTML tags by default', async () => {
		const { kernel } = await makeKernel();
		const res = await kernel.call<{ elements: KitElementV1[] }>('app-kit-list', {});
		expect(res.success, JSON.stringify(res.error)).toBe(true);
		const elements = must(res.data, 'res.data').elements;
		expect(elements[0]?.tag).toMatch(/^violet-/);
		const violet = elements.filter((e) => e.tag.startsWith('violet-'));
		expect(violet).toHaveLength(18);
		expect(elements).toHaveLength(34);
		const textField = elements.find((e) => e.tag === 'violet-text-field');
		expect(textField?.attributes).not.toContain('autocomplete');
		for (const el of elements) {
			for (const forbidden of ['class', 'style', 'href', 'src', 'onclick']) {
				expect(el.attributes, `${el.tag} must not allow ${forbidden}`).not.toContain(forbidden);
			}
		}
	});

	it('serves an injected kitAllowList source verbatim (detached copy)', async () => {
		const injected: KitElementV1[] = [
			{
				tag: 'violet-button',
				attributes: ['appearance', 'disabled'],
				events: ['click'],
				methods: ['focus'],
			},
			{
				tag: 'div',
				attributes: ['data-part', 'id'],
				events: ['click'],
				methods: ['focus'],
			},
		];
		const { kernel } = await makeKernel({ kitAllowList: () => injected });
		const res = await kernel.call<{ elements: KitElementV1[] }>('app-kit-list', {});
		expect(res.success).toBe(true);
		expect(res.data?.elements).toEqual(injected);
		// Mutating returned output never mutates the injected source.
		must(res.data?.elements[0], 'elements[0]').attributes.push('style');
		expect(must(injected[0], 'injected[0]').attributes).not.toContain('style');
	});
});
