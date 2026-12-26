/**
 * @fileoverview Phase 7's step 11 (its 10.1 to 10.5): team publication and approval on the hosted lane, one server
 * kernel and a browser per person (`scenarios/team-harness.ts`). P7-B1's units, and P7-B2's publication half.
 */

import type { CommandResult, JournalEntry } from '@lushly-dev/afd-core';
import { zodToJsonSchema } from '@lushly-dev/afd-server/define';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { GROCERIES, P7_MEMBER, P7_OWNER, type SeededDraftV1 } from '../../scenarios/p7-drafts.js';
import {
	createTeamHarness,
	seedDraft,
	type TeamBrowserV1,
	type TeamHarnessV1,
} from '../../scenarios/team-harness.js';
import { BUILDER_TOOLS } from '../copilot/builder.js';
import { HUMAN_COMMANDS } from '../identity/identity-commands.js';
import { OWNER_COMMANDS } from '../identity/member-commands.js';
import { DOCUMENT_KIT } from '../late/command-kit.js';
import type { MemberRoleV1 } from '../scope/access.js';
import { TEAM_SERVER_COMMANDS, type TeamVersionV1 } from '../trust-records.js';
import { APP_CALLABLE_SHELL_COMMANDS_V3 } from '../types.js';
import {
	ARTIFACT_LIMITS,
	ARTIFACT_VERSION_TABLE,
	artifactVersionRecordId,
	type StoredAppVersionV1,
	TEAM_CLAIM_TABLE,
	TEAM_FILES_TABLE,
	TEAM_LIMITS,
	TEAM_VERSION_TABLE,
	teamVersionKey,
} from './records.js';
import { artifactTaintSources } from './redact.js';
import { createRevocation } from './revoke.js';
import { createTeamCommands } from './team.js';
import { createTeamVersions, settleRemovedMember } from './team-server.js';

const ADA = P7_OWNER;
const BEA = P7_MEMBER;
const CY = 'mock-user-cy@example.com';
const DEE = 'mock-user-dee@example.com';
const ART = GROCERIES.id;
const OTHER = 'art_groceriesbbbbbbbbbbb';
const V1 = { artifact: ART, version: 1 };
const MARKER = 'p7-team-marker';

const BEAS: SeededDraftV1 = { ...GROCERIES, owner: BEA };

const harnesses: TeamHarnessV1[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.dispose();
});

type People = ReadonlyArray<readonly [string, MemberRoleV1]>;
const TEAM: People = [
	[ADA, 'owner'],
	[BEA, 'member'],
];

/** The hosted lane with `people`, each draft seeded into its owner's browser and published to them. */
async function team(
	people: People,
	drafts: readonly SeededDraftV1[] = [BEAS],
	afterRosterRead?: (person: string) => Promise<void>
): Promise<TeamHarnessV1> {
	const harness = await createTeamHarness(
		people.map(([id, role]) => ({ id, role })),
		afterRosterRead ? { afterRosterRead } : {}
	);
	harnesses.push(harness);
	for (const draft of drafts) await seedDraft(await harness.browser(draft.owner), draft, true);
	for (const [id] of people) await harness.browser(id);
	return harness;
}

const call = <T = unknown>(browser: TeamBrowserV1, command: string, input: unknown = {}) =>
	browser.parts.kernel.call<T>(command, input) as Promise<CommandResult<T>>;
const offer = (browser: TeamBrowserV1, version = 1, artifact = ART) =>
	call<{ version: TeamVersionV1; existing?: true }>(browser, 'app-publish-team', {
		artifact,
		version,
	});
const teamList = async (browser: TeamBrowserV1, state?: string) =>
	(
		await call<{ versions: TeamVersionV1[] }>(
			browser,
			'app-team-list',
			state === undefined ? {} : { state }
		)
	).data?.versions ?? [];
const serverRows = async (harness: TeamHarnessV1, table = TEAM_VERSION_TABLE) =>
	(await harness.server.store.list<{ id: string } & Partial<TeamVersionV1>>(table)).data;
const localVersion = async (browser: TeamBrowserV1, version = 1, artifact = ART) =>
	(await browser.store.get<StoredAppVersionV1>(
		ARTIFACT_VERSION_TABLE,
		artifactVersionRecordId(artifact, version)
	)) as StoredAppVersionV1;
const offerInput = async (browser: TeamBrowserV1, version = 1) => {
	const local = await localVersion(browser, version);
	return { artifact: ART, version, files: { ...local.files }, changelog: local.changelog };
};
/** A server record of another offer, written as the server writes one, for the limits. */
const putServerRecord = async (
	harness: TeamHarnessV1,
	artifact: string,
	version: number,
	fields: Partial<TeamVersionV1>
) => {
	const key = teamVersionKey('personal', artifact, version);
	const row: TeamVersionV1 = {
		id: `${artifact}/${version}`,
		workspace: 'personal',
		artifact,
		version,
		digest: `sha256-${artifact}-${version}`,
		changelog: 'Seeded.',
		publishedBy: CY,
		audience: 'team',
		approval: { state: 'declined', by: ADA, at: '2026-12-07T00:00:00.000Z', reason: 'No' },
		at: '2026-12-07T00:00:00.000Z',
		instance: `seeded-${artifact.slice(4, 10)}`,
		title: 'Seeded',
		grants: [],
		commands: [],
		sizes: { files: 1 },
		offeredAt: '2026-12-07T00:00:00.000Z',
		...fields,
	};
	await harness.server.store.batch([
		{ method: 'PUT', path: `/${TEAM_VERSION_TABLE}/${encodeURIComponent(key)}`, body: row },
	]);
};
const publishAgain = async (browser: TeamBrowserV1, times: number) => {
	for (let at = 0; at < times; at++) {
		const published = await call(browser, 'app-publish', {
			artifact: ART,
			revision: GROCERIES.revision,
			changelog: `Again ${at}.`,
		});
		expect(published.success, JSON.stringify(published.error)).toBe(true);
	}
};
/** A gate the roster read waits on once armed: `held` resolves when a read reaches it. */
function rosterGate() {
	let armed: string | undefined;
	let release: () => void = () => undefined;
	let reached: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const open = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		arm(person: string) {
			armed = person;
		},
		held,
		release,
		async wait(person: string) {
			if (armed !== person) return;
			armed = undefined;
			reached();
			await open;
		},
	};
}

describe('P7-B1: approval of the exact digest (T6)', () => {
	it('an offer is pending with the server’s digest, the self version’s; again with the same files is existing, with other files APP_VERSION_EXISTS', async () => {
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		const offered = await offer(bea);
		expect(offered.success, JSON.stringify(offered.error)).toBe(true);
		const local = await localVersion(bea);
		expect(offered.data?.version).toMatchObject({
			id: `${ART}/1`,
			version: 1,
			audience: 'team',
			approval: { state: 'pending' },
			publishedBy: BEA,
			instance: 'groceries',
			digest: local.digest,
		});
		expect(offered.data?.existing).toBeUndefined();
		// The server's one request was the offer, sent inside `app-publish-team`, and the local row keeps its mark.
		expect(bea.sent.filter((each) => each.command !== 'trust-record-snapshot')).toEqual([
			expect.objectContaining({ command: 'app-version-offer', person: BEA }),
		]);
		expect(local.offered).toBe(true);
		const listed = await call<{ versions: Array<Record<string, unknown>> }>(
			bea,
			'app-version-list',
			{ artifact: ART }
		);
		expect(listed.data?.versions[0]).not.toHaveProperty('offered');
		// The copy settled after the changed generation: Bea's list shows her pending offer, as the artifact's `self`.
		expect((await teamList(bea, 'pending')).map((row) => row.id)).toEqual([`${ART}/1`]);
		expect(
			(
				await call<{ artifact: { publication: string } }>(bea, 'app-artifact-get', {
					artifact: ART,
				})
			).data?.artifact.publication
		).toBe('self');

		const before = await serverRows(harness);
		const again = await offer(bea);
		// The server's answer and its snapshot name the version by its own id, never the store's key (10.2).
		expect(again.data).toMatchObject({
			existing: true,
			version: { id: `${ART}/1`, approval: { state: 'pending' } },
		});
		const ada = await harness.browser(ADA);
		await ada.focus();
		expect((await teamList(ada)).map((row) => row.id)).toEqual([`${ART}/1`]);
		const other = await harness.server.call(BEA, 'app-version-offer', {
			...(await offerInput(bea)),
			files: { ...local.files, 'README.md': '# Groceries, changed\n' },
		});
		expect(other.error?.code).toBe('APP_VERSION_EXISTS');
		expect(await serverRows(harness)).toEqual(before);
	});

	it('a member’s copy holds no other person’s pending offer, and their app-version-files is APP_VERSION_NOT_FOUND; owners hear of it', async () => {
		const harness = await team([...TEAM, [CY, 'member']]);
		const [ada, bea, cy] = await Promise.all([
			harness.browser(ADA),
			harness.browser(BEA),
			harness.browser(CY),
		]);
		expect((await offer(bea)).success).toBe(true);
		await cy.focus();
		await ada.focus();
		expect(await teamList(cy)).toEqual([]);
		expect((await call(cy, 'app-version-files', V1)).error?.code).toBe('APP_VERSION_NOT_FOUND');
		expect((await teamList(ada)).map((row) => row.approval.state)).toEqual(['pending']);
		const files = await call<{ files: Record<string, string>; version: TeamVersionV1 }>(
			ada,
			'app-version-files',
			V1
		);
		expect(files.success, JSON.stringify(files.error)).toBe(true);
		expect(files.data?.files).toEqual((await localVersion(bea)).files);
		// The settle's notice names the instance id and version alone, and opens the Team view (10.5).
		const notices = await call<{
			notifications: Array<{ title: string; action?: { command: string; input?: unknown } }>;
		}>(ada, 'notification-list', {});
		const waiting = notices.data?.notifications.find((each) => each.title.includes('waits'));
		expect(waiting).toMatchObject({
			title: "groceries version 1 waits for an owner's approval",
			action: { command: 'section-open', input: { section: 'builder', path: 'team' } },
		});
		// Approved, the member sees it, and its publisher hears.
		expect((await call(ada, 'app-publish-approve', V1)).success).toBe(true);
		await cy.focus();
		await bea.focus();
		expect((await teamList(cy, 'approved')).map((row) => row.id)).toEqual([`${ART}/1`]);
		expect((await call(cy, 'app-version-files', V1)).success).toBe(true);
		const told = await call<{ notifications: Array<{ title: string }> }>(
			bea,
			'notification-list',
			{}
		);
		expect(told.data?.notifications.map((each) => each.title)).toContain(
			'groceries version 1 was approved'
		);
		expect(
			(
				await call<{ artifact: { publication: string } }>(bea, 'app-artifact-get', {
					artifact: ART,
				})
			).data?.artifact.publication
		).toBe('team');
	});

	it('two owners: the publisher’s own approval is APP_APPROVER_IS_PUBLISHER, the other owner’s passes', async () => {
		const harness = await team(
			[
				[ADA, 'owner'],
				[DEE, 'owner'],
			],
			[GROCERIES]
		);
		const ada = await harness.browser(ADA);
		expect((await offer(ada)).success).toBe(true);
		expect((await harness.server.call(ADA, 'app-publish-approve', V1)).error?.code).toBe(
			'APP_APPROVER_IS_PUBLISHER'
		);
		const approved = await harness.server.call(DEE, 'app-publish-approve', V1);
		expect(approved.data).toMatchObject({ version: { approval: { state: 'approved', by: DEE } } });
		expect(
			(approved.data as { version: TeamVersionV1 }).version.approval.selfApproved
		).toBeUndefined();
	});

	it('a sole owner’s own approval is selfApproved, and stays so when a second owner joins', async () => {
		const harness = await team(TEAM, [GROCERIES]);
		const ada = await harness.browser(ADA);
		expect((await offer(ada)).success).toBe(true);
		const approved = await call<{ version: TeamVersionV1 }>(ada, 'app-publish-approve', V1);
		expect(approved.data?.version.approval).toMatchObject({
			state: 'approved',
			by: ADA,
			selfApproved: true,
		});
		harness.server.roster.set(DEE, 'owner');
		await ada.focus();
		expect((await teamList(ada))[0]?.approval.selfApproved).toBe(true);
		const [held] = await serverRows(harness);
		expect(held?.approval?.selfApproved).toBe(true);
	});

	it('competing approve, decline and withdraw on one pending version, in each order: exactly one succeeds', async () => {
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		await publishAgain(bea, 5);
		const orders = [
			['approve', 'decline', 'withdraw'],
			['approve', 'withdraw', 'decline'],
			['decline', 'approve', 'withdraw'],
			['decline', 'withdraw', 'approve'],
			['withdraw', 'approve', 'decline'],
			['withdraw', 'decline', 'approve'],
		] as const;
		let baseline: number | undefined;
		for (const [at, order] of orders.entries()) {
			const version = at + 1;
			expect((await offer(bea, version)).success).toBe(true);
			const target = { artifact: ART, version };
			const run = (kind: (typeof order)[number]) =>
				kind === 'approve'
					? harness.server.call(ADA, 'app-publish-approve', { ...target, baseline })
					: kind === 'decline'
						? harness.server.call(ADA, 'app-publish-decline', { ...target, reason: 'Not now' })
						: harness.server.call(BEA, 'app-publish-withdraw', target);
			const results = await Promise.all(order.map(run));
			expect(
				results.map((each) => (each.success ? 'ok' : each.error?.code)),
				order.join(', ')
			).toEqual(['ok', 'APP_VERSION_NOT_PENDING', 'APP_VERSION_NOT_PENDING']);
			const state = { approve: 'approved', decline: 'declined', withdraw: 'withdrawn' }[order[0]];
			const row = (await serverRows(harness)).find((each) => each.version === version);
			expect(row?.approval?.state).toBe(state);
			if (state === 'approved') baseline = version;
		}
	});

	it('two people offering one new id at once: one hears APP_ID_TAKEN, with neither’s artifact, title or name in it', async () => {
		const harness = await team(TEAM, [BEAS, { ...GROCERIES, id: OTHER }]);
		const [ada, bea] = await Promise.all([harness.browser(ADA), harness.browser(BEA)]);
		const [first, second] = await Promise.all([offer(ada, 1, OTHER), offer(bea)]);
		const outcomes = [first, second].map((each) => (each.success ? 'ok' : each.error?.code));
		expect(outcomes.sort()).toEqual(['APP_ID_TAKEN', 'ok']);
		const refused = JSON.stringify((first.success ? second : first).error);
		for (const secret of [ART, OTHER, 'Groceries', ADA, BEA, 'ada', 'bea'])
			expect(refused, secret).not.toContain(secret);
		expect(await serverRows(harness, TEAM_CLAIM_TABLE)).toHaveLength(1);
		expect(await serverRows(harness)).toHaveLength(1);
	});

	it('an offer over the team limit is refused before any request, and a failed server check writes nothing', async () => {
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		const local = await localVersion(bea);
		const big = 'x'.repeat(200 * 1024);
		const files = { ...local.files };
		for (let at = 0; at < 6; at++) files[`notes/n${at}.md`] = big;
		await bea.store.batch([
			{
				method: 'PUT',
				path: `/${ARTIFACT_VERSION_TABLE}/${encodeURIComponent(local.id)}`,
				body: { ...local, files },
			},
		]);
		const sent = bea.sent.length;
		const refused = await offer(bea);
		expect(refused.error).toMatchObject({
			code: 'APP_TOO_LARGE_FOR_TEAM',
			details: { max: TEAM_LIMITS.bodyBytes },
		});
		expect(bea.sent.length).toBe(sent);

		const broken = await harness.server.call(BEA, 'app-version-offer', {
			...(await offerInput(bea)),
			files: { ...local.files, 'loam-app.toml': 'manifest_version = 99\n' },
		});
		expect(broken.error?.code).toBe('APP_CHECK_FAILED');
		for (const table of [TEAM_VERSION_TABLE, TEAM_FILES_TABLE, TEAM_CLAIM_TABLE])
			expect(await serverRows(harness, table), table).toEqual([]);
	});

	it('each APP_ARTIFACT_LIMIT kind has its own suggestion', async () => {
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		const input = await offerInput(bea);
		const refusals: Record<string, CommandResult> = {};
		const many: Record<string, string> = {};
		for (let at = 0; at <= ARTIFACT_LIMITS.maxFiles; at++) many[`notes/n${at}.md`] = 'x';
		refusals.files = await harness.server.call(BEA, 'app-version-offer', { ...input, files: many });
		refusals.fileBytes = await harness.server.call(BEA, 'app-version-offer', {
			...input,
			files: { ...input.files, 'notes/big.md': 'x'.repeat(ARTIFACT_LIMITS.maxFileBytes + 1) },
		});
		const heavy: Record<string, string> = { ...input.files };
		for (let at = 0; at * ARTIFACT_LIMITS.maxFileBytes <= ARTIFACT_LIMITS.maxDraftBytes; at++)
			heavy[`notes/h${at}.md`] = 'x'.repeat(ARTIFACT_LIMITS.maxFileBytes);
		refusals.draftBytes = await harness.server.call(BEA, 'app-version-offer', {
			...input,
			files: heavy,
		});
		// The record at its largest: a changelog whose every character JSON escapes.
		refusals.teamRecord = await harness.server.call(BEA, 'app-version-offer', {
			...input,
			changelog: '"'.repeat(2_000),
		});
		const other = (at: number) =>
			`art_${'q'.repeat(18)}${String.fromCharCode(97 + Math.floor(at / 26))}${String.fromCharCode(97 + (at % 26))}`;
		// Ten pending offers of Bea's own, then twenty of this artifact's, then a hundred in the workspace.
		for (let at = 0; at < TEAM_LIMITS.offers; at++)
			await putServerRecord(harness, other(at), 1, {
				publishedBy: BEA,
				approval: { state: 'pending' },
			});
		refusals.offers = await harness.server.call(BEA, 'app-version-offer', input);
		await harness.server.store.batch(
			(await serverRows(harness)).map((row) => ({
				method: 'DELETE' as const,
				path: `/${TEAM_VERSION_TABLE}/${encodeURIComponent(teamVersionKey('personal', String(row.artifact), Number(row.version)))}`,
			}))
		);
		for (let version = 2; version < 2 + TEAM_LIMITS.teamVersions; version++)
			await putServerRecord(harness, ART, version, { publishedBy: BEA, instance: 'groceries' });
		refusals.teamVersions = await harness.server.call(BEA, 'app-version-offer', input);
		for (let at = 0; at < TEAM_LIMITS.workspaceTeamVersions - TEAM_LIMITS.teamVersions; at++)
			await putServerRecord(harness, other(at), 1, {});
		const freshInput = { ...input, artifact: OTHER };
		refusals.workspaceTeamVersions = await harness.server.call(
			BEA,
			'app-version-offer',
			freshInput
		);
		const suggestions = new Set<string>();
		for (const [limit, refused] of Object.entries(refusals)) {
			expect(refused.error, limit).toMatchObject({
				code: 'APP_ARTIFACT_LIMIT',
				details: { limit },
			});
			suggestions.add(String(refused.error?.suggestion));
		}
		expect(suggestions.size).toBe(Object.keys(refusals).length);
	});

	it('a removed member’s pending offer becomes withdrawn, an offer queued across the removal in either order leaves none pending', async () => {
		const gate = rosterGate();
		const harness = await team(TEAM, [BEAS], (person) => gate.wait(person));
		const bea = await harness.browser(BEA);
		// The offer reads Bea a member, then waits in the queue; her removal's settle queues behind it.
		gate.arm(BEA);
		const offering = offer(bea);
		await gate.held;
		harness.server.roster.delete(BEA);
		const removed = settleRemovedMember(harness.server.store, 'personal', BEA, 10);
		gate.release();
		expect((await offering).data?.version.approval.state).toBe('pending');
		expect(await removed).toBe(1);
		const [row] = await serverRows(harness);
		expect(row?.approval).toMatchObject({ state: 'withdrawn', by: BEA });

		// The removal first: her next offer reads her no member.
		const harness2 = await team(TEAM);
		const bea2 = await harness2.browser(BEA);
		harness2.server.roster.delete(BEA);
		const [count, late] = await Promise.all([
			settleRemovedMember(harness2.server.store, 'personal', BEA, 10),
			offer(bea2),
		]);
		expect(count).toBe(0);
		expect(late.error?.code).toBe('WORKSPACE_NOT_MEMBER');
		expect(await serverRows(harness2)).toEqual([]);
	});

	it('an approval queued across its caller’s loss of the owner role is OWNER_REQUIRED', async () => {
		const gate = rosterGate();
		const harness = await team([...TEAM, [DEE, 'owner']], [BEAS], (person) => gate.wait(person));
		const bea = await harness.browser(BEA);
		await publishAgain(bea, 1);
		expect((await offer(bea)).success).toBe(true);
		// Bea's second offer holds the queue; Ada's approval queues behind it, then Ada stops being an owner.
		gate.arm(BEA);
		const holding = offer(bea, 2);
		await gate.held;
		const approving = harness.server.call(ADA, 'app-publish-approve', V1);
		harness.server.roster.set(ADA, 'member');
		gate.release();
		expect((await holding).success).toBe(true);
		expect((await approving).error?.code).toBe('OWNER_REQUIRED');
		const row = (await serverRows(harness)).find((each) => each.version === 1);
		expect(row?.approval?.state).toBe('pending');
	});

	it('two accounts in one browser profile: an owner signed in after a member sees none of the member’s artifacts', async () => {
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		expect((await offer(bea)).success).toBe(true);
		expect((await harness.server.call(ADA, 'app-publish-approve', V1)).success).toBe(true);
		await bea.focus();
		// A self version after the approved one, and a draft never offered.
		await publishAgain(bea, 1);
		const secret = await call<{ artifact: { id: string } }>(bea, 'app-create', {
			title: 'Secret',
			headless: true,
		});
		expect(secret.success).toBe(true);
		const ada = await harness.browser(ADA, { store: bea.store });
		await ada.focus();
		expect(
			(await call<{ artifacts: unknown[] }>(ada, 'app-artifact-list', { owner: 'all' })).data
				?.artifacts
		).toEqual([]);
		for (const artifact of [ART, secret.data?.artifact.id])
			for (const command of ['app-artifact-get', 'app-version-list', 'app-draft-read'])
				expect((await call(ada, command, { artifact })).error?.code, command).toBe(
					'APP_ARTIFACT_NOT_FOUND'
				);
		// Only the team's copy shows her Bea's: the approved version, not the self one after it.
		expect((await teamList(ada)).map((row) => row.version)).toEqual([1]);
		expect((await call(ada, 'app-version-files', { artifact: ART, version: 2 })).error?.code).toBe(
			'APP_VERSION_NOT_FOUND'
		);
	});

	it('a copy the store holds for another person answers none of its versions until it is settled for this one', async () => {
		const harness = await team([...TEAM, [CY, 'member']]);
		await putServerRecord(harness, OTHER, 1, { approval: { state: 'pending' } });
		const ada = await harness.browser(ADA);
		await ada.focus();
		expect((await teamList(ada)).map((row) => row.publishedBy)).toContain(CY);
		// Bea signs in where Ada's copy is held: before her settle, her list shows nothing of it.
		const bea = await harness.browser(BEA, { store: ada.store });
		expect(await teamList(bea)).toEqual([]);
		await bea.focus();
		expect((await teamList(bea)).map((row) => row.publishedBy)).not.toContain(CY);
	});

	it('a removed caller, whom the provider refuses, hears WORKSPACE_NOT_MEMBER, never a retry', async () => {
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		harness.server.roster.delete(BEA);
		const refused = await harness.server.call(BEA, 'app-version-offer', await offerInput(bea));
		expect(refused.error?.code).toBe('WORKSPACE_NOT_MEMBER');
	});

	it(`no entry of the team operations, in either journal, holds ${MARKER}`, async () => {
		const marked: SeededDraftV1 = {
			...BEAS,
			files: {
				...BEAS.files,
				'loam-app.toml': String(BEAS.files['loam-app.toml']).replace(
					'reason = "Keeps the list."',
					`reason = "Keeps the list. ${MARKER}"`
				),
				'src/handlers.js': `// ${MARKER}\n${BEAS.files['src/handlers.js']}`,
				// A file named as a digest's key never passes the files off as already digested.
				digest: 'sha256-AAAA',
			},
		};
		const harness = await team(TEAM, [marked]);
		const [ada, bea] = await Promise.all([harness.browser(ADA), harness.browser(BEA)]);
		expect((await offer(bea)).success).toBe(true);
		await ada.focus();
		const files = await call<{ files: Record<string, string> }>(ada, 'app-version-files', V1);
		expect(files.data?.files['src/handlers.js']).toContain(MARKER);
		expect((await call(ada, 'app-publish-approve', V1)).success).toBe(true);
		const operations = new Set([
			'app-publish-team',
			'app-version-offer',
			'app-version-files',
			'app-publish-approve',
		]);
		let scanned = 0;
		for (const journal of [harness.server.journal, ada.journal, bea.journal]) {
			for (const entry of (await journal.read()) as JournalEntry[]) {
				if (!operations.has(entry.command)) continue;
				scanned++;
				expect(JSON.stringify(entry), entry.command).not.toContain(MARKER);
			}
		}
		expect(scanned).toBeGreaterThanOrEqual(6);
	});
});

describe('P7-B2: no agent (T5), publication half', () => {
	const SIX = [
		'app-publish-team',
		'app-version-offer',
		'app-publish-approve',
		'app-publish-decline',
		'app-publish-withdraw',
		'app-version-files',
	];

	it('each is a person’s or an owner’s; the agent interface hears HUMAN_REQUIRED before any request', async () => {
		for (const name of SIX)
			expect(HUMAN_COMMANDS.includes(name) || OWNER_COMMANDS.includes(name), name).toBe(true);
		expect(
			HUMAN_COMMANDS.includes('app-team-list') || OWNER_COMMANDS.includes('app-team-list')
		).toBe(false);
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		const sent = bea.sent.length;
		const inputs: Record<string, unknown> = {
			'app-publish-team': V1,
			'app-publish-approve': V1,
			'app-publish-decline': { ...V1, reason: 'No' },
			'app-publish-withdraw': V1,
			'app-version-files': V1,
		};
		for (const [name, input] of Object.entries(inputs))
			expect((await bea.parts.kernel.agent.call(name, input)).error?.code, name).toBe(
				'HUMAN_REQUIRED'
			);
		expect(bea.sent.length).toBe(sent);
		// `app-team-list` is an agent's read of the copy.
		expect((await bea.parts.kernel.agent.call('app-team-list', {})).success).toBe(true);
	});

	it('app-version-offer is the server’s alone: no browser registry, app port, builder session or menu reaches one', async () => {
		const harness = await team(TEAM);
		const bea = await harness.browser(BEA);
		expect((await call(bea, 'app-version-offer', await offerInput(bea))).error?.code).toBe(
			'COMMAND_NOT_FOUND'
		);
		expect(bea.parts.kernel.listCommands().map((each) => each.name)).not.toContain(
			'app-version-offer'
		);
		expect(APP_CALLABLE_SHELL_COMMANDS_V3).not.toContain('app-version-offer');
		for (const name of [...SIX, ...TEAM_SERVER_COMMANDS])
			expect(BUILDER_TOOLS, name).not.toContain(name);
		// Only `app-publish-team`'s handler sends it.
		expect(bea.sent.map((each) => each.command)).not.toContain('app-version-offer');
		expect((await offer(bea)).success).toBe(true);
		expect(bea.sent.map((each) => each.command)).toContain('app-version-offer');
		// A notice's action naming one is refused (`paletteVerdict`).
		for (const command of SIX) {
			const pushed = await call(bea, 'notification-push', {
				title: 'Do it',
				action: { command, label: 'Go', input: V1 },
			});
			expect(pushed.success, command).toBe(false);
			expect(pushed.error?.code, command).toMatch(
				/^(OVERLAY_ITEM_RESERVED|NOTIFICATION_ACTION_FOREIGN)$/
			);
		}
	});

	it('app-team-list taints a session with each artifact it names, once', () => {
		const listed = {
			success: true,
			data: {
				versions: [
					{ artifact: ART, version: 2 },
					{ artifact: ART, version: 1 },
					{ artifact: OTHER, version: 1 },
				],
			},
		} as CommandResult;
		expect(artifactTaintSources('app-team-list', {}, listed)).toEqual([
			`artifact:${ART}`,
			`artifact:${OTHER}`,
		]);
	});

	it('every team definition, the browser’s and the server’s, writes the JSON Schema of its schema', () => {
		const store = new MemoryAdapter();
		const browser = createTeamCommands({
			store,
			workspace: 'personal',
			kit: DOCUMENT_KIT,
			trust: () => undefined,
			person: () => undefined,
			isHostedOwner: () => false,
			serial: (work) => work(),
			owned: async () => ({
				refusal: DOCUMENT_KIT.kernelFailure('APP_ARTIFACT_NOT_FOUND', 'No', 'No'),
			}),
		});
		const server = createTeamVersions({
			store,
			workspace: 'personal',
			kit: DOCUMENT_KIT,
			personKey: () => undefined,
			roster: () => undefined,
			deploymentInstances: () => [],
		});
		// Step 13's `app-revoke-self`, the browser's alone (10.2).
		const revocation = createRevocation({
			store,
			workspace: 'personal',
			kit: DOCUMENT_KIT,
			apps: () => ({}) as never,
			person: () => undefined,
			teamRows: async () => [],
			ownCopy: () => false,
			versions: { installedFor: async () => [] },
			serial: (work) => work(),
			teamLock: (work) => work(),
			owned: async () => ({
				refusal: DOCUMENT_KIT.kernelFailure('APP_ARTIFACT_NOT_FOUND', 'No', 'No'),
			}),
		});
		const all = [...browser.commands, ...server.commands, ...revocation.commands];
		expect(all.map((command) => command.name).sort()).toEqual([
			'app-publish-approve',
			'app-publish-approve',
			'app-publish-decline',
			'app-publish-decline',
			'app-publish-team',
			'app-publish-withdraw',
			'app-publish-withdraw',
			'app-revoke',
			'app-revoke',
			'app-revoke-self',
			'app-team-list',
			'app-version-files',
			'app-version-files',
			'app-version-offer',
		]);
		for (const command of all)
			expect(command.jsonSchema, command.name).toEqual(zodToJsonSchema(command.inputSchema));
	});
});
