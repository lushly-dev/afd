/**
 * @fileoverview Phase 7's step 12 (its 10.7): `app-install` and `app-uninstall`, an own version on every lane and an
 * approved team version on the hosted lane, one server kernel and a browser per person (`scenarios/team-harness.ts`).
 * P7-B3's units, and P7-B2's install half.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
	GROCERIES,
	P7_MEMBER,
	P7_OWNER,
	P7_SEEDS,
	type SeededDraftV1,
} from '../../scenarios/p7-drafts.js';
import { builderOptions, p7Base, type SeededKernel } from '../../scenarios/seeds.js';
import {
	confirmAs,
	createTeamHarness,
	installAs,
	seedDraft,
	seedTeam,
	TEAM_PROVIDER,
	type TeamBrowserV1,
	type TeamHarnessV1,
	teamDeployment,
} from '../../scenarios/team-harness.js';
import { BUILDER_TOOLS } from '../copilot/builder.js';
import { HUMAN_COMMANDS } from '../identity/identity-commands.js';
import { purgePersonStore } from '../identity/person-lifecycle.js';
import { scopedPorts } from '../scope/fixtures.js';
import { SHELL_COMMAND_NAMES } from '../shell-command-names.js';
import { replayKernel } from '../testing.js';
import type { TeamVersionV1 } from '../trust-records.js';
import {
	type AppCheckPortV1,
	ARTIFACT_INSTALL_TABLE,
	ARTIFACT_STORE_TABLE,
	type ArtifactInstallV1,
	type ArtifactStoreRecordV1,
	type ArtifactTeamCopyV1,
	TEAM_COPY_TABLE,
	TEAM_FILES_TABLE,
	TEAM_REVOKED_TABLE,
	TEAM_VERSION_TABLE,
	teamVersionKey,
} from './records.js';
import type { TeamVersionFilesV1 } from './team-server.js';

const ADA = P7_OWNER;
const BEA = P7_MEMBER;
const ART = GROCERIES.id;
const KEY = teamVersionKey('personal', ART, 1);

const harnesses: TeamHarnessV1[] = [];
let local: SeededKernel | undefined;
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.dispose();
	await local?.dispose();
	local = undefined;
});

/** The check, refusing every set of files once `refusing.on` is set: 10.9's "a rule injected for the test". */
const refusing = { on: false };
afterEach(() => {
	refusing.on = false;
});
let checkPort: Promise<AppCheckPortV1> | undefined;
const injectedCheck = (): Promise<AppCheckPortV1> => {
	checkPort ??= builderOptions()
		.then((built) => built.appCheck())
		.then((port) => ({
			...port,
			checkApp(files, options) {
				const report = port.checkApp(files, options);
				if (!refusing.on) return report;
				const rule = {
					code: 'TEST_RULE',
					key: 'loam-app.toml',
					message: 'A rule the test injected refuses these files',
					suggestion: 'Nothing: the test asked for it',
				};
				return { ...report, ok: false, refusals: [...report.refusals, rule] };
			},
		}));
	return checkPort;
};

/** `p7-team-approved`: Bea's Groceries version 1, approved for the team by Ada. */
async function approved(): Promise<TeamHarnessV1> {
	const harness = await seedTeam(P7_SEEDS['p7-team-approved'] as never, {
		appCheck: injectedCheck,
	});
	harnesses.push(harness);
	return harness;
}

const call = <T = unknown>(browser: TeamBrowserV1, command: string, input: unknown = {}) =>
	browser.parts.kernel.call<T>(command, input) as Promise<CommandResult<T>>;
const rows = async <T>(browser: { store: TeamBrowserV1['store'] }, table: string) =>
	((await browser.store.list<T>(table)).data ?? []) as T[];
/** What a browser sent the server but the snapshot reads, from `from` on. */
const requests = (browser: TeamBrowserV1, from = 0) =>
	browser.sent.slice(from).filter((each) => each.command !== 'trust-record-snapshot');
/** The server's stored files of version 1, changed by `change`, as a server that answers other bytes would hold them. */
async function rewriteServerFiles(
	harness: TeamHarnessV1,
	change: (held: TeamVersionFilesV1) => TeamVersionFilesV1
): Promise<void> {
	const held = (await harness.server.store.get<TeamVersionFilesV1>(
		TEAM_FILES_TABLE,
		KEY
	)) as TeamVersionFilesV1;
	const path = `/${TEAM_FILES_TABLE}/${encodeURIComponent(KEY)}`;
	await harness.server.store.batch([
		{ method: 'DELETE', path },
		{ method: 'PUT', path, body: change(structuredClone(held)) },
	]);
}
/** Ada's copy of the approved version, changed by `change`, as a settle of another record would leave it. */
async function rewriteCopy(
	browser: TeamBrowserV1,
	change: (row: TeamVersionV1 & { id: string }) => TeamVersionV1
): Promise<void> {
	const [row] = await rows<TeamVersionV1 & { id: string }>(browser, TEAM_VERSION_TABLE);
	if (!row) throw new Error('No copy row');
	const path = `/${TEAM_VERSION_TABLE}/${encodeURIComponent(row.id)}`;
	await browser.store.batch([
		{ method: 'DELETE', path },
		{ method: 'PUT', path, body: change(structuredClone(row)) },
	]);
}
/** Nothing of an install in `browser`: no install row and no team copy. */
async function nothingInstalled(browser: TeamBrowserV1): Promise<void> {
	expect(
		(await rows<ArtifactInstallV1>(browser, ARTIFACT_INSTALL_TABLE)).filter(
			(row) => row.person === browser.person
		)
	).toEqual([]);
	expect(await rows(browser, TEAM_COPY_TABLE)).toEqual([]);
}

describe('P7-B3: a second person installs (T11)', () => {
	it('Ada installs Bea’s approved version after a grant review built from the verified files, and runs it on her own store', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const bea = await harness.browser(BEA);
		const before = ada.sent.length;
		let shown: { title?: string; prompt?: string; preview?: unknown } | undefined;
		const installed = await installAs(ada.parts.kernel, { artifact: ART }, (prompt) => {
			shown = prompt;
			return true;
		});
		expect(installed, JSON.stringify(installed.error)).toMatchObject({
			success: true,
			data: { instance: 'groceries', version: 1, audience: 'team' },
		});
		// The review names the version resolved for an omitted one, the files' commands and grant reasons, the digest.
		const copy = (await rows<ArtifactTeamCopyV1>(ada, TEAM_COPY_TABLE))[0];
		expect(shown?.preview).toMatchObject({
			command: 'app-install',
			labels: 'per-part',
			data: {
				version: 1,
				audience: 'team',
				digest: copy?.digest,
				commands: ['groceries-item-add', 'groceries-item-list'],
				grants: { trust: 'content', store: 'Keeps the list.' },
			},
		});
		expect(requests(ada, before).map((each) => each.command)).toEqual(['app-version-files']);
		expect(await rows<ArtifactInstallV1>(ada, ARTIFACT_INSTALL_TABLE)).toMatchObject([
			{ artifact: ART, version: 1, person: ADA, audience: 'team' },
		]);
		// The installed copy runs the approved bundles byte for byte.
		const served = (await harness.server.store.get<TeamVersionFilesV1>(
			TEAM_FILES_TABLE,
			KEY
		)) as TeamVersionFilesV1;
		expect(copy?.files).toEqual(served.files);
		expect(copy?.bundles).toEqual(served.bundles);
		// Her store is her own: the author's copy never reads it.
		expect((await call(ada, 'groceries-item-add', { name: 'Lentils' })).success).toBe(true);
		expect((await call<{ items: unknown[] }>(ada, 'groceries-item-list')).data?.items).toEqual([
			{ name: 'Lentils' },
		]);
		expect((await call<{ items: unknown[] }>(bea, 'groceries-item-list')).data?.items).toEqual([]);
		const kept = await rows<ArtifactStoreRecordV1>(ada, ARTIFACT_STORE_TABLE);
		expect(kept.every((row) => row.person === ADA && row.copy === 'installed')).toBe(true);
		// Bea cannot delete the artifact while the team uses it.
		expect((await call(bea, 'app-artifact-delete', { artifact: ART })).error?.code).toBe(
			'APP_ARTIFACT_INSTALLED'
		);
	});

	it('a declined review writes nothing', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const declined = await installAs(ada.parts.kernel, { artifact: ART }, () => false);
		expect(declined.success).toBe(false);
		await nothingInstalled(ada);
		expect((await call(ada, 'groceries-item-list')).error?.code).toBe('COMMAND_NOT_FOUND');
	});

	it('files or bundles that differ from the approved digest are APP_INSTALL_CHECK_FAILED (digest), and ask nothing', async () => {
		for (const change of [
			(held: TeamVersionFilesV1) => ({
				...held,
				files: { ...held.files, 'README.md': '# Other\n' },
			}),
			(held: TeamVersionFilesV1) => ({
				...held,
				bundles: { ...held.bundles, handlers: `${held.bundles.handlers}\n// more` },
			}),
		]) {
			const harness = await approved();
			const ada = await harness.browser(ADA);
			await rewriteServerFiles(harness, change);
			let asked = false;
			const refused = await installAs(ada.parts.kernel, { artifact: ART }, () => {
				asked = true;
				return true;
			});
			expect(refused.error).toMatchObject({
				code: 'APP_INSTALL_CHECK_FAILED',
				details: { reason: 'digest' },
			});
			expect(asked).toBe(false);
			await nothingInstalled(ada);
		}
	});

	it('a check that now refuses the files is APP_INSTALL_CHECK_FAILED (check) with its codes, for a team version and the author’s own', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const bea = await harness.browser(BEA);
		refusing.on = true;
		const refused = await installAs(ada.parts.kernel, { artifact: ART });
		expect(refused.error).toMatchObject({
			code: 'APP_INSTALL_CHECK_FAILED',
			details: { reason: 'check', refusals: ['TEST_RULE'] },
		});
		await nothingInstalled(ada);
		// The author's reinstall runs the fresh check too (D49).
		const own = await installAs(bea.parts.kernel, { artifact: ART });
		expect(own.error).toMatchObject({
			code: 'APP_INSTALL_CHECK_FAILED',
			details: { reason: 'check' },
		});
		refusing.on = false;
		expect(await installAs(bea.parts.kernel, { artifact: ART })).toMatchObject({
			success: true,
			data: { instance: 'groceries', version: 1, audience: 'self' },
		});
	});

	it('an answer whose own manifest widens the grants installs under the files’ grants; a copy whose grants differ is APP_INSTALL_CHECK_FAILED (manifest)', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		await rewriteServerFiles(harness, (held) => ({
			...held,
			manifest: {
				...(held.manifest as object),
				grants: [
					{ name: 'store', reason: 'Keeps the list.' },
					{ name: 'documents', reason: 'Widened' },
				],
			},
		}));
		let words = '';
		expect(
			await installAs(ada.parts.kernel, { artifact: ART }, (prompt) => {
				words = JSON.stringify(prompt);
				return true;
			})
		).toMatchObject({ success: true });
		expect(words).toContain('Keeps the list.');
		expect(words).not.toContain('documents');
		const [copy] = await rows<ArtifactTeamCopyV1>(ada, TEAM_COPY_TABLE);
		const grants = (copy?.manifest as { grants?: Array<{ name: string }> } | undefined)?.grants;
		expect(grants?.map((grant) => grant.name)).toEqual(['store']);

		const second = await approved();
		const other = await second.browser(ADA);
		await rewriteCopy(other, (row) => ({ ...row, grants: ['store', 'documents'] }));
		const refused = await installAs(other.parts.kernel, { artifact: ART });
		expect(refused.error).toMatchObject({
			code: 'APP_INSTALL_CHECK_FAILED',
			details: { reason: 'manifest' },
		});
		await nothingInstalled(other);
	});

	it('an instance held by the installer’s own artifact is APP_INSTANCE_CONFLICT, naming the rename', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const adas: SeededDraftV1 = { ...GROCERIES, id: 'art_groceriesccccccccccc', owner: ADA };
		await seedDraft(ada, adas, false);
		const refused = await installAs(ada.parts.kernel, { artifact: ART });
		expect(refused.error).toMatchObject({
			code: 'APP_INSTANCE_CONFLICT',
			suggestion: expect.stringContaining('app-import'),
		});
		await nothingInstalled(ada);
	});

	it('an instance the installer’s own artifact takes while the review is open is APP_INSTANCE_CONFLICT at the final write', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const adas: SeededDraftV1 = { ...GROCERIES, id: 'art_groceriesccccccccccc', owner: ADA };
		const refused = await installAs(ada.parts.kernel, { artifact: ART }, async () => {
			await seedDraft(ada, adas, false);
			return true;
		});
		expect(refused.error?.code).toBe('APP_INSTANCE_CONFLICT');
		await nothingInstalled(ada);
		expect((await call(ada, 'groceries-item-list')).error?.code).toBe('COMMAND_NOT_FOUND');
	});

	it('a person who signs out while the review is open installs nothing: SESSION_CHANGED at the final write', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const stopped = await installAs(ada.parts.kernel, { artifact: ART }, async () => {
			expect((await call(ada, 'auth-sign-out', {})).success).toBe(true);
			return true;
		});
		expect(stopped.error?.code, JSON.stringify(stopped)).toBe('SESSION_CHANGED');
		await nothingInstalled(ada);
	});

	it('a loaded team install keeps its id from the installer’s own artifact published later (checkArtifactInstall)', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		expect((await installAs(ada.parts.kernel, { artifact: ART })).success).toBe(true);
		const adas: SeededDraftV1 = { ...GROCERIES, id: 'art_groceriesccccccccccc', owner: ADA };
		await seedDraft(ada, adas, false);
		const published = await call(ada, 'app-publish', {
			artifact: adas.id,
			revision: adas.revision,
			changelog: 'Mine.',
		});
		expect(published.error?.code, JSON.stringify(published)).toBe('APP_INSTANCE_CONFLICT');
		expect(await rows<ArtifactInstallV1>(ada, ARTIFACT_INSTALL_TABLE)).toMatchObject([
			{ artifact: ART, audience: 'team' },
		]);
	});

	it('a purge deletes the person’s install and a team copy no other install names, read again under the install lock', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		expect((await installAs(ada.parts.kernel, { artifact: ART })).success).toBe(true);
		const other: ArtifactInstallV1 = {
			id: 'personal~art~per_other',
			workspace: 'personal',
			artifact: ART,
			person: 'per_other',
			version: 1,
			at: '2026-12-08T00:00:00.000Z',
			audience: 'team',
		};
		// Another person in this profile installs the same version while the purge waits for the lock.
		await purgePersonStore(ada.store, ADA, {
			workspace: 'personal',
			stripProjectAccess: false,
			teamLock: async (work) => {
				await ada.store.create(ARTIFACT_INSTALL_TABLE, other as never);
				return work();
			},
		});
		expect(await rows<ArtifactInstallV1>(ada, ARTIFACT_INSTALL_TABLE)).toEqual([other]);
		expect(await rows(ada, TEAM_COPY_TABLE)).toHaveLength(1);
		// Once no install names it, the copy goes with the last one.
		await purgePersonStore(ada.store, 'per_other', {
			workspace: 'personal',
			stripProjectAccess: false,
		});
		expect(await rows(ada, ARTIFACT_INSTALL_TABLE)).toEqual([]);
		expect(await rows(ada, TEAM_COPY_TABLE)).toEqual([]);
	});

	it('a revoked version, here or in the copy, is APP_VERSION_REVOKED; one not approved or not there is APP_VERSION_NOT_FOUND', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		expect((await installAs(ada.parts.kernel, { artifact: ART, version: 2 })).error).toMatchObject({
			code: 'APP_VERSION_NOT_FOUND',
			suggestion: expect.stringContaining('app-team-list'),
		});
		await ada.store.batch([
			{
				method: 'PUT',
				path: `/${TEAM_REVOKED_TABLE}/${encodeURIComponent(KEY)}`,
				body: { id: KEY, artifact: ART, version: 1, at: '2026-12-08T00:00:00.000Z' },
			},
		]);
		expect((await installAs(ada.parts.kernel, { artifact: ART, version: 1 })).error?.code).toBe(
			'APP_VERSION_REVOKED'
		);
		expect((await installAs(ada.parts.kernel, { artifact: ART })).error?.code).toBe(
			'APP_VERSION_NOT_FOUND'
		);
		await nothingInstalled(ada);

		const second = await approved();
		const other = await second.browser(ADA);
		await rewriteCopy(other, (row) => ({
			...row,
			revoked: { by: ADA, at: '2026-12-08T00:00:00.000Z', reason: 'Broken' },
		}));
		expect((await installAs(other.parts.kernel, { artifact: ART, version: 1 })).error?.code).toBe(
			'APP_VERSION_REVOKED'
		);
	});

	it('app-uninstall, once the person confirms it as destructive, removes the row, the person’s namespace and the unused copy; declined, it deletes nothing; again it is APP_INSTANCE_NOT_FOUND', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const bea = await harness.browser(BEA);
		expect((await installAs(ada.parts.kernel, { artifact: ART })).success).toBe(true);
		await call(ada, 'groceries-item-add', { name: 'Lentils' });
		await call(bea, 'groceries-item-add', { name: 'Rice' });
		let shown: unknown;
		const declined = await confirmAs(
			ada.parts.kernel,
			'app-uninstall',
			{ instance: 'groceries' },
			(prompt) => {
				shown = prompt;
				return false;
			}
		);
		expect(declined.success).toBe(false);
		expect(shown).toMatchObject({ command: 'app-uninstall', input: { instance: 'groceries' } });
		expect((await call<{ items: unknown[] }>(ada, 'groceries-item-list')).data?.items).toEqual([
			{ name: 'Lentils' },
		]);
		expect(await rows(ada, TEAM_COPY_TABLE)).toHaveLength(1);
		expect(
			await confirmAs(ada.parts.kernel, 'app-uninstall', { instance: 'groceries' })
		).toMatchObject({ success: true });
		await nothingInstalled(ada);
		expect(await rows(ada, ARTIFACT_STORE_TABLE)).toEqual([]);
		expect((await call(ada, 'groceries-item-list')).error?.code).toBe('COMMAND_NOT_FOUND');
		expect((await call(ada, 'app-uninstall', { instance: 'groceries' })).error?.code).toBe(
			'APP_INSTANCE_NOT_FOUND'
		);
		// The author's own install and data are untouched.
		expect((await call<{ items: unknown[] }>(bea, 'groceries-item-list')).data?.items).toEqual([
			{ name: 'Rice' },
		]);
	});

	it('a reload loads the team install from the copy, and not once the version is revoked', async () => {
		const harness = await approved();
		const ada = await harness.browser(ADA);
		expect((await installAs(ada.parts.kernel, { artifact: ART })).success).toBe(true);
		await call(ada, 'groceries-item-add', { name: 'Lentils' });
		const reloaded = await harness.browser(ADA, { store: ada.store });
		await reloaded.focus();
		expect((await call<{ items: unknown[] }>(reloaded, 'groceries-item-list')).data?.items).toEqual(
			[{ name: 'Lentils' }]
		);
		await ada.store.batch([
			{
				method: 'PUT',
				path: `/${TEAM_REVOKED_TABLE}/${encodeURIComponent(KEY)}`,
				body: { id: KEY, artifact: ART, version: 1, at: '2026-12-08T00:00:00.000Z' },
			},
		]);
		const revoked = await harness.browser(ADA, { store: ada.store });
		await revoked.focus();
		expect((await call(revoked, 'groceries-item-list')).success).toBe(false);
	});

	it('the author’s reinstall of an own version, on the hosted, desktop-shaped and local kernels, replaces the install and keeps the data', async () => {
		const harness = await approved();
		const bea = await harness.browser(BEA);
		await call(bea, 'groceries-item-add', { name: 'Rice' });
		const before = bea.sent.length;
		expect(await installAs(bea.parts.kernel, { artifact: ART, version: 1 })).toMatchObject({
			success: true,
			data: { instance: 'groceries', version: 1, audience: 'self' },
		});
		expect(requests(bea, before)).toEqual([]);
		expect((await call<{ items: unknown[] }>(bea, 'groceries-item-list')).data?.items).toEqual([
			{ name: 'Rice' },
		]);

		// The desktop-shaped kernel (`p7-base`: provider identity on the desktop host) and local mode's.
		for (const provider of [true, false]) {
			await local?.dispose();
			local = await p7Base({ provider });
			const published = await local.kernel.call('app-publish', {
				artifact: ART,
				revision: GROCERIES.revision,
				changelog: 'First.',
			});
			expect(published.success, JSON.stringify(published.error)).toBe(true);
			await local.kernel.call('groceries-item-add', { name: 'Oats' });
			expect(await installAs(local.kernel as never, { artifact: ART })).toMatchObject({
				success: true,
				data: { instance: 'groceries', version: 1, audience: 'self' },
			});
			expect(
				(await local.kernel.call<{ items: unknown[] }>('groceries-item-list')).data?.items
			).toEqual([{ name: 'Oats' }]);
			// Off the hosted lane, an artifact the browser does not hold is not found.
			expect(
				(await installAs(local.kernel as never, { artifact: 'art_groceriesbbbbbbbbbbb' })).error
					?.code
			).toBe('APP_ARTIFACT_NOT_FOUND');
		}
	});

	it('D227: a team install granted documents, projects and settings makes its calls in the installer’s browser, none reaching serverCall', async () => {
		const harness = await createTeamHarness([
			{ id: ADA, role: 'owner' },
			{ id: BEA, role: 'member' },
		]);
		harnesses.push(harness);
		const bea = await harness.browser(BEA);
		const ada = await harness.browser(ADA);
		const created = await call<{ artifact: { id: string } }>(bea, 'app-create', {
			title: 'Probe',
			headless: true,
		});
		const id = (created.data as { artifact: { id: string } }).artifact.id;
		const written = await call<{ revision: number }>(bea, 'app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { 'loam-app.toml': PROBE_MANIFEST, 'src/handlers.js': PROBE_HANDLERS },
		});
		expect(written.success, JSON.stringify(written.error)).toBe(true);
		expect((await call(bea, 'app-check', { artifact: id })).success).toBe(true);
		const revision = (written.data as { revision: number }).revision;
		expect(
			(await call(bea, 'app-publish', { artifact: id, revision, changelog: 'P.' })).success
		).toBe(true);
		expect((await call(bea, 'app-publish-team', { artifact: id, version: 1 })).success).toBe(true);
		await ada.focus();
		expect((await call(ada, 'app-publish-approve', { artifact: id, version: 1 })).success).toBe(
			true
		);
		const installed = await installAs(ada.parts.kernel, { artifact: id });
		expect(installed, JSON.stringify(installed.error)).toMatchObject({ success: true });
		const before = ada.sent.length;
		const probe = async (name: string, input: unknown = {}) => {
			const answered = await call<{ answer: CommandResult }>(ada, 'probe-call', { name, input });
			expect(answered.success, name).toBe(true);
			return answered.data?.answer as CommandResult;
		};
		// Each read runs its handler in Ada's browser: the lists answer, and a settings read past the app's own sections
		// is that handler's own refusal.
		expect((await probe('project-list')).success).toBe(true);
		expect((await probe('document-list')).success).toBe(true);
		expect(
			(await probe('setting-get', { section: 'copilot.turn', key: 'units' })).error?.code
		).toBe('SETTING_NOT_OWNED');
		// The link writes the grant admits are refused in her browser as a handler's nested mutations, and the shell's own
		// link write is local too.
		for (const name of ['document-link-add', 'document-link-remove'])
			expect((await probe(name, { from: 'doc_a', to: 'doc_b' })).error?.code, name).toBe(
				'NESTED_MUTATION_REFUSED'
			);
		expect((await call(ada, 'document-link-add', { from: 'doc_a', to: 'doc_b' })).success).toBe(
			false
		);
		// Nothing of it reached the server: the whole log, snapshots included.
		expect(ada.sent.slice(before)).toEqual([]);
	});
});

describe('P7-B3: replay (10.3)', () => {
	const replayOptions = async (members: ReadonlyArray<readonly [string, 'owner' | 'member']>) => {
		const built = await builderOptions();
		const calls: unknown[] = [];
		return {
			calls,
			options: {
				identity: TEAM_PROVIDER,
				deployment: teamDeployment(),
				ports: {
					...scopedPorts(),
					openHandlerWorker: built.openHandlerWorker,
					serverCall: async (request: unknown) => {
						calls.push(request);
						return {
							result: {
								success: false,
								error: { code: 'SERVER_UNAVAILABLE', message: 'No', suggestion: 'No' },
							},
						};
					},
				},
				membership: { mode: 'provider' as const, members: new Map(members), digest: 'team' },
				appCheck: injectedCheck,
			} as Parameters<typeof replayKernel>[1],
		};
	};

	it('replays a journal with an offer and the author’s own reinstall whole, with no call; a team install stops at its entry', async () => {
		const harness = await createTeamHarness(
			[
				{ id: ADA, role: 'owner' },
				{ id: BEA, role: 'member' },
			],
			{ appCheck: injectedCheck }
		);
		harnesses.push(harness);
		const bea = await harness.browser(BEA);
		const ada = await harness.browser(ADA);
		// Bea's draft made by commands, so her journal holds all of it.
		const created = await call<{ artifact: { id: string } }>(bea, 'app-create', {
			title: 'Groceries',
			headless: true,
		});
		const id = (created.data as { artifact: { id: string } }).artifact.id;
		const written = await call<{ revision: number }>(bea, 'app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { ...GROCERIES.files },
		});
		expect(written.success, JSON.stringify(written.error)).toBe(true);
		const revision = (written.data as { revision: number }).revision;
		expect((await call(bea, 'app-check', { artifact: id })).success).toBe(true);
		expect(
			(await call(bea, 'app-publish', { artifact: id, revision, changelog: 'One.' })).success
		).toBe(true);
		expect((await call(bea, 'app-publish-team', { artifact: id, version: 1 })).success).toBe(true);
		await ada.focus();
		expect((await call(ada, 'app-publish-approve', { artifact: id, version: 1 })).success).toBe(
			true
		);
		await bea.focus();
		await call(bea, 'groceries-item-add', { name: 'Rice' });
		// Version 2 is published while the review of version 1 is open: she installs, and the replay installs, version 1.
		const reinstalled = await installAs(bea.parts.kernel, { artifact: id }, async () => {
			const next = await call<{ revision: number }>(bea, 'app-draft-write', {
				artifact: id,
				expectedRevision: revision,
				files: { ...GROCERIES.files, 'README.md': '# Groceries, again\n' },
			});
			expect(next.success, JSON.stringify(next.error)).toBe(true);
			const second = (next.data as { revision: number }).revision;
			expect((await call(bea, 'app-check', { artifact: id })).success).toBe(true);
			expect(
				(await call(bea, 'app-publish', { artifact: id, revision: second, changelog: 'Two.' }))
					.success
			).toBe(true);
			return true;
		});
		expect(reinstalled).toMatchObject({ success: true, data: { version: 1, audience: 'self' } });
		expect((await installAs(ada.parts.kernel, { artifact: id })).success).toBe(true);

		// No entry of an install, its review or the overlays listed while it was open holds the files or the grants'
		// reasons (10.3's journals); the installer's journal holds them nowhere.
		const scanned = new Set(['app-install', 'prompt-settle', 'overlay-list']);
		for (const browser of [ada, bea]) {
			for (const entry of await browser.journal.read())
				if (browser === ada || scanned.has(entry.command)) {
					expect(JSON.stringify(entry), entry.command).not.toContain('Keeps the list.');
					expect(JSON.stringify(entry), entry.command).not.toContain('serveWorkerHandlers');
				}
		}

		const own = await replayOptions([
			[ADA, 'owner'],
			[BEA, 'member'],
		]);
		const replayed = await replayKernel(await bea.journal.read(), own.options);
		expect(replayed.report.diverged).toBe(false);
		expect(own.calls).toEqual([]);

		const team = await replayOptions([
			[ADA, 'owner'],
			[BEA, 'member'],
		]);
		const entries = await ada.journal.read();
		const at = entries.find((entry) => entry.command === 'app-install');
		expect(at).toMatchObject({ unreplayable: true, lossy: true });
		await expect(replayKernel(entries, team.options)).rejects.toMatchObject({
			code: 'REPLAY_ENTRY_TRUNCATED',
			details: { seq: at?.seq, command: 'app-install' },
		});
		expect(team.calls).toEqual([]);
	});
});

describe('P7-B2: no agent installs (T5)', () => {
	it('app-install and app-uninstall are human commands of the shell, no builder tool, and the agent interface is refused before any request', async () => {
		for (const name of ['app-install', 'app-uninstall']) {
			expect(HUMAN_COMMANDS).toContain(name);
			expect(SHELL_COMMAND_NAMES).toContain(name);
			expect(BUILDER_TOOLS).not.toContain(name);
		}
		const harness = await approved();
		const ada = await harness.browser(ADA);
		const before = ada.sent.length;
		expect((await ada.parts.kernel.agent.call('app-install', { artifact: ART })).error?.code).toBe(
			'HUMAN_REQUIRED'
		);
		expect(
			(await ada.parts.kernel.agent.call('app-uninstall', { instance: 'groceries' })).error?.code
		).toBe('HUMAN_REQUIRED');
		expect(requests(ada, before)).toEqual([]);
		await nothingInstalled(ada);
	});
});

const PROBE_MANIFEST = `manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "probe"
title = "Probe"
version = "0.1.0"
description = "Calls what it is told to, and says what it got."
kind = "view"
domains = ["probe"]

[view]
runtime = "worker"
handlers = "dist/handlers.js"

[[grants]]
name = "store"
reason = "Keeps a note."

[[grants]]
name = "documents"
reason = "Reads your notes."

[[grants]]
name = "projects"
reason = "Reads your projects."

[[grants]]
name = "settings"
reason = "Reads your theme."

[[commands]]
name = "probe-call"
title = "Call a command"
description = "Call one command by name and return what it answered."
effects = ["inspect"]
input_schema = { type = "object", properties = { name = { type = "string" }, input = { type = "object" } }, required = ["name"], additionalProperties = false }
`;

const PROBE_HANDLERS = `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

serveWorkerHandlers({
	async call(input, ctx) {
		const answer = await ctx.client.call(input.name, input.input ?? {});
		return { success: true, data: { answer } };
	},
});
`;
