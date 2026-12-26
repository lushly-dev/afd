/**
 * @fileoverview Phase 7's step 13 (its 10.5, 10.6; D207, D225): revocation, in the revoking browser at once and in
 * another at its next settle, `app-revoke-self`, and a refused snapshot's stop (`APP_TEAM_STALE`). One server kernel and
 * a browser per person (`scenarios/team-harness.ts`). P7-B4's units, and P7-B2's revocation half.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GROCERIES, P7_MEMBER, P7_OWNER, P7_SEEDS } from '../../scenarios/p7-drafts.js';
import { builderOptions } from '../../scenarios/seeds.js';
import {
	createTeamHarness,
	installAs,
	seedTeam,
	TEAM_PROVIDER,
	type TeamBrowserV1,
	type TeamHarnessV1,
	teamDeployment,
} from '../../scenarios/team-harness.js';
import { BUILDER_TOOLS } from '../copilot/builder.js';
import { HUMAN_COMMANDS } from '../identity/identity-commands.js';
import { OWNER_COMMANDS } from '../identity/member-commands.js';
import { scopedPorts } from '../scope/fixtures.js';
import { replayKernel } from '../testing.js';
import {
	canonicalJson,
	type ServerCallAnswerV1,
	type ServerCallRequestV1,
	type TeamVersionV1,
	TRUST_RECORDS_MAX_BYTES,
	type TrustRecordSnapshotV1,
} from '../trust-records.js';
import {
	type AppCheckPortV1,
	ARTIFACT_INSTALL_TABLE,
	type ArtifactInstallV1,
	TEAM_LIMITS,
	TEAM_REVOKED_TABLE,
	TEAM_STALE_TABLE,
	TEAM_VERSION_TABLE,
	teamVersionKey,
} from './records.js';

const ADA = P7_OWNER;
const BEA = P7_MEMBER;
const ART = GROCERIES.id;
const V1 = { artifact: ART, version: 1 };
const KEY = teamVersionKey('personal', ART, 1);
const REASON = 'Wrong totals.';

const harnesses: TeamHarnessV1[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.dispose();
});

/** A promise and its resolver, for a call held in flight. */
function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/**
 * The harness's hooks a unit drives: a handler call held in flight in one person's browser, the workers closed, and a
 * server answer replaced (a snapshot too large to keep, a `generation` of `''`, an answer lost).
 */
function hooks() {
	const state = {
		hold: undefined as
			| { person: string; command: string; entered: () => void; gate: Promise<void> }
			| undefined,
		closed: [] as string[],
		oversized: false,
		blankGeneration: new Set<string>(),
		lose: new Set<string>(),
		/** Records every snapshot adds to its `teamVersions`. */
		teamVersions: [] as TeamVersionV1[],
		/** Each snapshot shows every version unrevoked, as an older one settled late would. */
		unrevoke: false,
		/** Run once while the next snapshot is fetched, after the refresh read its stop. */
		duringFetch: undefined as (() => Promise<void>) | undefined,
	};
	const options: Parameters<typeof createTeamHarness>[1] = {
		async beforeHandler(person, command) {
			const hold = state.hold;
			if (hold && hold.person === person && hold.command === command) {
				state.hold = undefined;
				hold.entered();
				await hold.gate;
			}
		},
		workerClosed(person, instance) {
			state.closed.push(`${person}:${instance}`);
		},
		async answer(_person, request: ServerCallRequestV1, answered: ServerCallAnswerV1) {
			if (state.lose.has(request.command))
				return {
					result: {
						success: false,
						error: {
							code: 'SERVER_UNAVAILABLE',
							message: 'No answer',
							suggestion: 'Try again',
							retryable: true,
						},
					},
				};
			if (state.blankGeneration.has(request.command)) return { ...answered, generation: '' };
			if (request.command === 'trust-record-snapshot' && state.duringFetch) {
				const during = state.duringFetch;
				state.duringFetch = undefined;
				await during();
			}
			if (
				state.unrevoke &&
				request.command === 'trust-record-snapshot' &&
				answered.result.success
			) {
				const snapshot = answered.result.data as TrustRecordSnapshotV1;
				return {
					...answered,
					result: {
						success: true,
						data: {
							...snapshot,
							generation: `${snapshot.generation}-older`,
							teamVersions: (snapshot.teamVersions ?? []).map(({ revoked: _, ...row }) => row),
						},
					},
				};
			}
			if (
				state.teamVersions.length > 0 &&
				request.command === 'trust-record-snapshot' &&
				answered.result.success
			) {
				const snapshot = answered.result.data as TrustRecordSnapshotV1;
				return {
					...answered,
					result: {
						success: true,
						data: {
							...snapshot,
							generation: `${snapshot.generation}-${state.teamVersions.length}`,
							teamVersions: [...(snapshot.teamVersions ?? []), ...state.teamVersions],
						},
					},
				};
			}
			if (
				state.oversized &&
				request.command === 'trust-record-snapshot' &&
				answered.result.success
			) {
				const snapshot = answered.result.data as TrustRecordSnapshotV1;
				// Over phase 6's bound, as a workspace with too many projects answers.
				const [project] = snapshot.projects;
				const big = {
					...(project ?? {}),
					id: 'prj_big',
					name: 'x'.repeat(TRUST_RECORDS_MAX_BYTES),
				};
				return {
					...answered,
					result: {
						success: true,
						data: {
							...snapshot,
							generation: `${snapshot.generation}-big`,
							projects: [...snapshot.projects, big],
						},
					},
				};
			}
			return undefined;
		},
	};
	/** Hold `person`'s next call of `command` in its handler; `entered` resolves once it runs, `release` lets it go on. */
	const hold = (person: string, command: string) => {
		const entered = deferred();
		const gate = deferred();
		state.hold = { person, command, entered: entered.resolve, gate: gate.promise };
		return { entered: entered.promise, release: gate.resolve };
	};
	return { state, options, hold };
}

/** `p7-team-installed`: Bea's Groceries version 1, approved and installed by Ada; Bea's own install of it beside. */
async function installed(
	options: Parameters<typeof createTeamHarness>[1] = {}
): Promise<TeamHarnessV1> {
	const harness = await seedTeam(P7_SEEDS['p7-team-installed'] as never, options);
	harnesses.push(harness);
	return harness;
}

const call = <T = unknown>(browser: TeamBrowserV1, command: string, input: unknown = {}) =>
	browser.parts.kernel.call<T>(command, input) as Promise<CommandResult<T>>;
const code = (result: CommandResult) => (result.success ? 'ok' : result.error?.code);
const apps = async (browser: TeamBrowserV1) =>
	(
		await call<{
			active: string | null;
			apps: Array<{ instance: string; state: string; error?: unknown }>;
		}>(browser, 'app-list')
	).data;
const listed = (browser: TeamBrowserV1) => ({
	palette: browser.parts.kernel.listCommands().some((each) => each.name === 'groceries-item-list'),
	agent: browser.parts.kernel.agent
		.listCommands()
		.some((each) => each.name === 'groceries-item-list'),
});
const publish = async (browser: TeamBrowserV1, changelog: string) => {
	const published = await call<{ version: { version: number } }>(browser, 'app-publish', {
		artifact: ART,
		revision: GROCERIES.revision,
		changelog,
	});
	expect(published.success, JSON.stringify(published.error)).toBe(true);
	return (published.data as { version: { version: number } }).version.version;
};
const installRow = async (browser: TeamBrowserV1) =>
	(await browser.store.list<ArtifactInstallV1>(ARTIFACT_INSTALL_TABLE)).data.find(
		(row) => row.person === browser.person
	);

describe('P7-B4: revocation (T7)', () => {
	it('in the revoking browser, at once: the view closes, the worker ends, a call in flight and every new call answer APP_VERSION_REVOKED, the commands leave the lists, a reinstall is refused', async () => {
		const { state, options, hold } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		expect(code(await call(ada, 'groceries-item-add', { name: 'Lentils' }))).toBe('ok');
		expect(code(await call(ada, 'app-open', { instance: 'groceries' }))).toBe('ok');
		expect(listed(ada)).toEqual({ palette: true, agent: true });
		// A port the chrome took before, as a surface or a view frame holds one.
		const port = ada.parts.kernel.appPort('groceries');
		expect(code(await port.call('item-list', {}))).toBe('ok');
		expect(code(await port.call('appearance-get', {}))).toBe('ok');

		const held = hold(ADA, 'item-list');
		const inFlight = call(ada, 'groceries-item-list');
		await held.entered;
		const revoked = await call<{ versions: TeamVersionV1[] }>(ada, 'app-revoke', {
			...V1,
			reason: REASON,
		});
		expect(revoked.success, JSON.stringify(revoked.error)).toBe(true);
		expect(revoked.data?.versions.map((row) => [row.version, row.revoked?.reason])).toEqual([
			[1, REASON],
		]);
		// Before the call in flight is let go, its worker has ended and the view closed (10.6's revoking browser).
		expect(state.closed).toContain(`${ADA}:groceries`);
		const shown = await apps(ada);
		expect(shown?.apps.find((app) => app.instance === 'groceries')).toMatchObject({
			state: 'refused',
			error: { code: 'APP_VERSION_REVOKED' },
		});
		expect(shown?.active).not.toBe('groceries');
		held.release();
		expect((await inFlight).error).toMatchObject({ code: 'APP_VERSION_REVOKED' });

		const again = await call(ada, 'groceries-item-list');
		expect(again.error).toMatchObject({
			code: 'APP_VERSION_REVOKED',
			suggestion: expect.stringContaining('app-install'),
		});
		expect(listed(ada)).toEqual({ palette: false, agent: false });
		expect(code(await call(ada, 'app-open', { instance: 'groceries' }))).toBe(
			'APP_VERSION_REVOKED'
		);
		// The port taken before the stop reaches nothing (D201).
		expect(code(await port.call('item-list', {}))).toBe('APP_VERSION_REVOKED');
		// A shell command under its grants too: nothing it calls runs any more.
		expect(code(await port.call('appearance-get', {}))).toBe('APP_VERSION_REVOKED');
		expect(await ada.store.get(TEAM_REVOKED_TABLE, KEY)).toMatchObject({
			artifact: ART,
			version: 1,
		});
		expect(code(await installAs(ada.parts.kernel, V1))).toBe('APP_VERSION_REVOKED');
		// The install row stays: the person uninstalls it, or installs another version (10.6).
		expect(await installRow(ada)).toMatchObject({ version: 1, audience: 'team' });
	});

	it('in another browser, the author’s own install runs until its next settle, then stops; a call running then finishes and its worker ends after it (D207)', async () => {
		const { state, options, hold } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		const bea = await harness.browser(BEA);
		expect(code(await call(bea, 'groceries-item-add', { name: 'Rice' }))).toBe('ok');
		// Her view is open.
		expect(code(await call(bea, 'app-open', { instance: 'groceries' }))).toBe('ok');
		expect(code(await call(ada, 'app-revoke', { ...V1, reason: REASON }))).toBe('ok');
		// Bea's browser has not heard: her own self install runs as before (D207's bound).
		expect(code(await call(bea, 'groceries-item-list'))).toBe('ok');
		expect(listed(bea)).toEqual({ palette: true, agent: true });

		const held = hold(BEA, 'item-list');
		const running = call<{ items: unknown[] }>(bea, 'groceries-item-list');
		await held.entered;
		await bea.focus();
		// The settle stopped it: new calls refuse, the call already running goes on.
		expect(code(await call(bea, 'groceries-item-add', { name: 'Oats' }))).toBe(
			'APP_VERSION_REVOKED'
		);
		// Its open view closed at the settle, and it does not open again.
		expect((await apps(bea))?.active).not.toBe('groceries');
		expect(code(await call(bea, 'app-open', { instance: 'groceries' }))).toBe(
			'APP_VERSION_REVOKED'
		);
		expect(state.closed).not.toContain(`${BEA}:groceries`);
		held.release();
		expect((await running).data?.items).toEqual([{ name: 'Rice' }]);
		expect(state.closed).toContain(`${BEA}:groceries`);
		expect(listed(bea)).toEqual({ palette: false, agent: false });
		// Her artifact's publication reads revoked once every version is (10.1).
		const read = await call<{ artifact: { publication: string } }>(bea, 'app-artifact-get', {
			artifact: ART,
		});
		expect(read.data?.artifact.publication).toBe('revoked');
		// Told, as its publisher, once (10.5).
		const notices = await call<{ notifications: Array<{ title: string }> }>(
			bea,
			'notification-list'
		);
		expect(
			notices.data?.notifications.filter((each) => each.title === 'groceries version 1 was revoked')
		).toHaveLength(1);
		// A reload loads it stopped (10.7's load).
		const reloaded = await harness.browser(BEA, { store: bea.store });
		await reloaded.focus();
		expect(code(await call(reloaded, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
		expect(listed(reloaded)).toEqual({ palette: false, agent: false });
	});

	it('reaches another browser at its very next refresh, though each refresh before it was answered unchanged (#5992)', async () => {
		const harness = await installed();
		const ada = await harness.browser(ADA);
		const bea = await harness.browser(BEA);
		await bea.focus();
		await bea.focus();
		const asked = () =>
			bea.sent
				.filter((each) => each.command === 'trust-record-snapshot')
				.map((each) => each.input as { closed: true; known?: string });
		const known = asked().at(-1)?.known;
		const answer = async () =>
			(await harness.server.call(BEA, 'trust-record-snapshot', { closed: true, known })).data;
		expect(await answer()).toEqual({ generation: known, unchanged: true });

		expect(code(await call(ada, 'app-revoke', { ...V1, reason: REASON }))).toBe('ok');
		const told = (await answer()) as TrustRecordSnapshotV1;
		expect(told.teamVersions?.[0]?.revoked?.reason).toBe(REASON);
		expect(code(await call(bea, 'groceries-item-list'))).toBe('ok');
		const before = asked().length;
		await bea.focus();
		// One question, which named the generation from before the revocation, and the stop is in force.
		expect(asked().slice(before)).toEqual([{ closed: true, known }]);
		expect(code(await call(bea, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
	});

	it('an installer who is not the publisher is told once at the settle that holds it revoked, an older snapshot settled after it included', async () => {
		const { state, options } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		// Revoked on the server, so Ada's browser learns it at a settle, not from the answer.
		expect(code(await harness.server.call(ADA, 'app-revoke', { ...V1, reason: REASON }))).toBe(
			'ok'
		);
		expect(code(await call(ada, 'groceries-item-list'))).toBe('ok');
		await ada.focus();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
		await ada.focus();
		const notices = await call<{
			notifications: Array<{ title: string; action?: { command: string; input: unknown } }>;
		}>(ada, 'notification-list');
		const told = notices.data?.notifications.filter(
			(each) => each.title === 'groceries version 1 was revoked'
		);
		expect(told).toHaveLength(1);
		expect(told?.[0]?.action).toMatchObject({
			command: 'section-open',
			input: { section: 'builder', path: 'team' },
		});
		// An older snapshot that shows it approved, then the revoked one again: still stopped, and told only once.
		state.unrevoke = true;
		await ada.focus();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
		state.unrevoke = false;
		await ada.focus();
		const after = await call<{ notifications: Array<{ title: string }> }>(ada, 'notification-list');
		expect(
			after.data?.notifications.filter((each) => each.title === 'groceries version 1 was revoked')
		).toHaveLength(1);
	});

	it('app-revoke with no version revokes every live one; again it is APP_VERSION_NOT_REVOCABLE; a member is OWNER_REQUIRED', async () => {
		const harness = await installed();
		const ada = await harness.browser(ADA);
		const bea = await harness.browser(BEA);
		const two = await publish(bea, 'Two.');
		expect(code(await call(bea, 'app-publish-team', { artifact: ART, version: two }))).toBe('ok');
		await ada.focus();
		expect(
			code(await call(ada, 'app-publish-approve', { artifact: ART, version: two, baseline: 1 }))
		).toBe('ok');
		const three = await publish(bea, 'Three.');
		expect(code(await call(bea, 'app-publish-team', { artifact: ART, version: three }))).toBe('ok');
		expect(code(await call(bea, 'app-revoke', { artifact: ART, reason: REASON }))).toBe(
			'OWNER_REQUIRED'
		);
		const all = await call<{ versions: TeamVersionV1[] }>(ada, 'app-revoke', {
			artifact: ART,
			reason: REASON,
		});
		// The pending one is left as it is.
		expect(all.data?.versions.map((row) => row.version).sort()).toEqual([1, two]);
		const none = await call(ada, 'app-revoke', { artifact: ART, reason: REASON });
		expect(none.error).toMatchObject({
			code: 'APP_VERSION_NOT_REVOCABLE',
			suggestion: expect.stringContaining('app-publish-decline'),
		});
		expect(code(await call(ada, 'app-revoke', { artifact: ART, version: 1, reason: REASON }))).toBe(
			'APP_VERSION_NOT_REVOCABLE'
		);
		expect(code(await call(ada, 'app-revoke', { artifact: ART, version: 9, reason: REASON }))).toBe(
			'APP_VERSION_NOT_FOUND'
		);
	});

	it('app-revoke-self revokes an own version not offered, or declined or withdrawn, and stops the author’s install; pending, approved or revoked is APP_VERSION_NOT_REVOCABLE', async () => {
		const harness = await installed();
		const bea = await harness.browser(BEA);
		const two = await publish(bea, 'Two.');
		expect((await installRow(bea))?.version).toBe(two);
		expect(code(await call(bea, 'groceries-item-list'))).toBe('ok');
		const revoked = await call<{ version: { version: number; revoked?: { reason: string } } }>(
			bea,
			'app-revoke-self',
			{ artifact: ART, version: two, reason: REASON }
		);
		expect(revoked.data?.version).toMatchObject({ version: two, revoked: { reason: REASON } });
		expect(revoked.data?.version).not.toHaveProperty('files');
		expect(code(await call(bea, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
		expect(code(await installAs(bea.parts.kernel, { artifact: ART, version: two }))).toBe(
			'APP_VERSION_REVOKED'
		);
		const refusal = async (version: number) =>
			(await call(bea, 'app-revoke-self', { artifact: ART, version, reason: REASON })).error;
		expect(await refusal(two)).toMatchObject({ code: 'APP_VERSION_NOT_REVOCABLE' });
		expect(await refusal(1)).toMatchObject({
			code: 'APP_VERSION_NOT_REVOCABLE',
			suggestion: expect.stringContaining('app-revoke'),
		});
		const three = await publish(bea, 'Three.');
		expect(code(await call(bea, 'app-publish-team', { artifact: ART, version: three }))).toBe('ok');
		expect(await refusal(three)).toMatchObject({
			code: 'APP_VERSION_NOT_REVOCABLE',
			suggestion: expect.stringContaining('app-publish-withdraw'),
		});
		expect(code(await call(bea, 'app-publish-withdraw', { artifact: ART, version: three }))).toBe(
			'ok'
		);
		await bea.focus();
		expect(
			code(await call(bea, 'app-revoke-self', { artifact: ART, version: three, reason: REASON }))
		).toBe('ok');
		expect(await refusal(7)).toMatchObject({ code: 'APP_VERSION_NOT_FOUND' });
		// Another person's artifact is not theirs to revoke.
		const ada = await harness.browser(ADA);
		expect(
			code(await call(ada, 'app-revoke-self', { artifact: ART, version: 1, reason: REASON }))
		).toBe('APP_ARTIFACT_NOT_FOUND');
	});

	it('another tab over the same store refuses at once, for app-revoke-self and for app-revoke, before it hears any settle', async () => {
		const harness = await installed();
		const bea = await harness.browser(BEA);
		const two = await publish(bea, 'Two.');
		const beaTab = await harness.browser(BEA, { store: bea.store });
		// The tab's view is open, and its port, as the view's frame holds it, calls a shell command under its grants.
		expect(code(await call(beaTab, 'app-open', { instance: 'groceries' }))).toBe('ok');
		const port = beaTab.parts.kernel.appPort('groceries');
		expect(code(await port.call('appearance-get', {}))).toBe('ok');
		expect(
			code(await call(bea, 'app-revoke-self', { artifact: ART, version: two, reason: REASON }))
		).toBe('ok');
		// The port's next call reads the stop, with no command of the tab's own run first.
		expect(code(await port.call('appearance-get', {}))).toBe('APP_VERSION_REVOKED');
		// It drained there too: its view closed and its commands left the lists.
		expect((await apps(beaTab))?.active).not.toBe('groceries');
		expect(listed(beaTab)).toEqual({ palette: false, agent: false });
		expect(code(await call(beaTab, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');

		const ada = await harness.browser(ADA);
		const adaTab = await harness.browser(ADA, { store: ada.store });
		expect(code(await call(adaTab, 'app-open', { instance: 'groceries' }))).toBe('ok');
		expect(listed(adaTab)).toEqual({ palette: true, agent: true });
		expect(code(await call(ada, 'app-revoke', { ...V1, reason: REASON }))).toBe('ok');
		// A refresh alone closes the tab's view and takes its commands out of the lists.
		await adaTab.focus();
		expect((await apps(adaTab))?.active).not.toBe('groceries');
		expect(listed(adaTab)).toEqual({ palette: false, agent: false });
		expect(code(await call(adaTab, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
	});

	it('tells the automations’ executors once each revocation is saved, by app-revoke, by app-revoke-self and by a refresh that brings one (#5991)', async () => {
		const harness = await installed();
		const [ada, bea] = [await harness.browser(ADA), await harness.browser(BEA)];
		const heard: unknown[] = [];
		const channel = new BroadcastChannel('loam-automations:personal');
		channel.onmessage = (event) => heard.push(event.data);
		const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
		try {
			expect(code(await call(ada, 'app-revoke', { ...V1, reason: REASON }))).toBe('ok');
			await settled();
			// The word alone: which version is read from the store.
			expect(heard).toEqual(['revoked']);
			await bea.focus();
			await settled();
			expect(
				await bea.store.get(TEAM_REVOKED_TABLE, teamVersionKey('personal', ART, 1))
			).toBeTruthy();
			expect(heard).toEqual(['revoked', 'revoked']);
			// A refresh that brings none says nothing.
			await bea.focus();
			await settled();
			expect(heard).toHaveLength(2);
			const version = await publish(bea, 'Two.');
			const own = { artifact: ART, version, reason: REASON };
			expect(code(await call(bea, 'app-revoke-self', own))).toBe('ok');
			await settled();
			expect(heard).toHaveLength(3);
			// One refused saves nothing, and says nothing.
			expect(code(await call(bea, 'app-revoke-self', own))).toBe('APP_VERSION_NOT_REVOCABLE');
			await settled();
			expect(heard).toHaveLength(3);
		} finally {
			channel.close();
		}
	});

	it('revokes though the executors cannot be told (#5991)', async () => {
		const harness = await installed();
		const ada = await harness.browser(ADA);
		const post = vi.fn(() => {
			throw new Error('The channel is closed');
		});
		vi.stubGlobal(
			'BroadcastChannel',
			class {
				postMessage = post;
				close() {}
			}
		);
		try {
			expect(code(await call(ada, 'app-revoke', { ...V1, reason: REASON }))).toBe('ok');
		} finally {
			vi.unstubAllGlobals();
		}
		expect(post).toHaveBeenCalledOnce();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
	});

	it('tells the executors though the app’s stop here failed (#5991)', async () => {
		const ada = await (await installed()).browser(ADA);
		const post = vi.fn();
		vi.stubGlobal(
			'BroadcastChannel',
			class {
				postMessage = post;
				close() {}
			}
		);
		const { list } = ada.store;
		ada.store.list = (async (table: string, filter: never) => {
			const saved = await ada.store.get(TEAM_REVOKED_TABLE, teamVersionKey('personal', ART, 1));
			if (saved && table === ARTIFACT_INSTALL_TABLE) throw new Error('The store is closed');
			return list.call(ada.store, table, filter);
		}) as never;
		try {
			expect(code(await call(ada, 'app-revoke', { ...V1, reason: REASON }))).not.toBe('ok');
		} finally {
			vi.unstubAllGlobals();
		}
		expect(post.mock.calls).toEqual([['revoked']]);
	});

	it('closes the channel it could not tell the executors on (#5991)', async () => {
		const ada = await (await installed()).browser(ADA);
		const close = vi.fn();
		vi.stubGlobal(
			'BroadcastChannel',
			class {
				postMessage() {
					throw new Error('The channel is closed');
				}
				close = close;
			}
		);
		try {
			expect(code(await call(ada, 'app-revoke', { ...V1, reason: REASON }))).toBe('ok');
		} finally {
			vi.unstubAllGlobals();
		}
		expect(close).toHaveBeenCalledOnce();
	});

	it('app-revoke-self of a version whose offer’s answer was lost is APP_VERSION_NOT_REVOCABLE, and its result is journaled with its manifest as a digest', async () => {
		const { state, options } = hooks();
		const harness = await installed(options);
		const bea = await harness.browser(BEA);
		const two = await publish(bea, 'Two.');
		state.lose.add('app-version-offer');
		expect(code(await call(bea, 'app-publish-team', { artifact: ART, version: two }))).toBe(
			'SERVER_UNAVAILABLE'
		);
		state.lose.clear();
		const refused = await call(bea, 'app-revoke-self', {
			artifact: ART,
			version: two,
			reason: REASON,
		});
		expect(refused.error).toMatchObject({
			code: 'APP_VERSION_NOT_REVOCABLE',
			suggestion: expect.stringContaining('app-publish-team'),
		});
		const three = await publish(bea, 'Three.');
		expect(
			code(await call(bea, 'app-revoke-self', { artifact: ART, version: three, reason: REASON }))
		).toBe('ok');
		const entry = (await bea.journal.read()).findLast(
			(each) => each.command === 'app-revoke-self' && each.result.success
		);
		const manifest = (entry?.result.data as { version?: { manifest?: unknown } } | undefined)
			?.version?.manifest;
		expect(manifest).toMatchObject({ digest: expect.stringMatching(/^sha256-/) });
	});

	it('approve racing revoke: approve first gives two successes and a revoked version; revoke first is APP_VERSION_NOT_REVOCABLE, then approved (P7-B1)', async () => {
		const harness = await installed();
		const bea = await harness.browser(BEA);
		for (const [first, version] of [
			['approve', await publish(bea, 'Two.')],
			['revoke', await publish(bea, 'Three.')],
		] as const) {
			expect(code(await call(bea, 'app-publish-team', { artifact: ART, version }))).toBe('ok');
			const target = { artifact: ART, version };
			const approve = () =>
				harness.server.call(ADA, 'app-publish-approve', { ...target, baseline: 1 });
			const revoke = () => harness.server.call(ADA, 'app-revoke', { ...target, reason: REASON });
			const results = await Promise.all(
				first === 'approve' ? [approve(), revoke()] : [revoke(), approve()]
			);
			const row = (
				await harness.server.store.list<{ id: string } & TeamVersionV1>(TEAM_VERSION_TABLE)
			).data.find((each) => each.artifact === ART && each.version === version);
			if (first === 'approve') {
				expect(results.map(code)).toEqual(['ok', 'ok']);
				expect(row).toMatchObject({ approval: { state: 'approved' }, revoked: { reason: REASON } });
			} else {
				expect(results.map(code)).toEqual(['APP_VERSION_NOT_REVOCABLE', 'ok']);
				expect(row?.approval.state).toBe('approved');
				expect(row?.revoked).toBeUndefined();
			}
		}
	});

	it('a revocation while the author’s grant review is open ends revoked, by the final read', async () => {
		const harness = await installed();
		const bea = await harness.browser(BEA);
		const result = await installAs(bea.parts.kernel, V1, async () => {
			expect(code(await harness.server.call(ADA, 'app-revoke', { ...V1, reason: REASON }))).toBe(
				'ok'
			);
			// Another tab of Bea's, over the same store, settles it while the review is open.
			const tab = await harness.browser(BEA, { store: bea.store });
			await tab.focus();
			return true;
		});
		expect(code(result)).toBe('APP_VERSION_REVOKED');
		await bea.focus();
		expect(code(await call(bea, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
	});

	it('a revocation while a team install’s check is held at its third step ends revoked', async () => {
		const gate = { held: undefined as Promise<void> | undefined, entered: deferred() };
		const port = builderOptions().then((built) => built.appCheck());
		const appCheck = async (): Promise<AppCheckPortV1> => {
			if (gate.held) gate.entered.resolve();
			await gate.held;
			return port;
		};
		const harness = await seedTeam(P7_SEEDS['p7-team-approved'] as never, { appCheck });
		harnesses.push(harness);
		const ada = await harness.browser(ADA);
		const release = deferred();
		gate.held = release.promise;
		const installing = installAs(ada.parts.kernel, V1);
		// The install is at its third step, its check held, before the revocation.
		await gate.entered.promise;
		expect(code(await harness.server.call(ADA, 'app-revoke', { ...V1, reason: REASON }))).toBe(
			'ok'
		);
		const tab = await harness.browser(ADA, { store: ada.store });
		await tab.focus();
		release.resolve();
		expect(code(await installing)).toBe('APP_VERSION_REVOKED');
		expect(await installRow(ada)).toBeUndefined();
	});

	it("a replay of an own reinstall after a revocation answered with generation '' is refused as the live run was", async () => {
		const { state, options } = hooks();
		state.blankGeneration.add('app-revoke');
		const harness = await createTeamHarness(
			[
				{ id: ADA, role: 'owner' },
				{ id: BEA, role: 'member' },
			],
			options
		);
		harnesses.push(harness);
		const ada = await harness.browser(ADA);
		// Ada's own Groceries, made by commands so her journal holds all of it, offered and approved by her as the sole owner.
		const created = await call<{ artifact: { id: string } }>(ada, 'app-create', {
			title: 'Groceries',
			headless: true,
		});
		const id = (created.data as { artifact: { id: string } }).artifact.id;
		const own = { artifact: id, version: 1 };
		const written = await call<{ revision: number }>(ada, 'app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: { ...GROCERIES.files },
		});
		expect(written.success, JSON.stringify(written.error)).toBe(true);
		const revision = (written.data as { revision: number }).revision;
		expect(code(await call(ada, 'app-check', { artifact: id }))).toBe('ok');
		expect(
			code(await call(ada, 'app-publish', { artifact: id, revision, changelog: 'One.' }))
		).toBe('ok');
		expect(code(await call(ada, 'app-publish-team', own))).toBe('ok');
		expect(code(await call(ada, 'app-publish-approve', own))).toBe('ok');
		await ada.focus();
		const before = ada.sent.length;
		expect(code(await call(ada, 'app-revoke', { ...own, reason: REASON }))).toBe('ok');
		// No settle followed the blank generation, yet the revocation is written here and her own install stopped.
		expect(ada.sent.slice(before).map((each) => each.command)).toEqual(['app-revoke']);
		expect(await ada.store.get(TEAM_REVOKED_TABLE, teamVersionKey('personal', id, 1))).toBeTruthy();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
		expect(code(await installAs(ada.parts.kernel, own))).toBe('APP_VERSION_REVOKED');
		// Its publication reads revoked at once, from what this browser knows, before any snapshot shows it.
		const read = await call<{ artifact: { publication: string } }>(ada, 'app-artifact-get', {
			artifact: id,
		});
		expect(read.data?.artifact.publication).toBe('revoked');
		// And the team list shows who revoked it and why, as the answer said.
		const team = await call<{ versions: TeamVersionV1[] }>(ada, 'app-team-list', {});
		expect(
			team.data?.versions.find((row) => row.artifact === id && row.version === 1)?.revoked
		).toMatchObject({ by: ADA, reason: REASON, at: expect.stringMatching(/^\d{4}-/) });

		const built = await builderOptions();
		const calls: unknown[] = [];
		const entries = await ada.journal.read();
		const revoke = entries.find((entry) => entry.command === 'app-revoke');
		expect(revoke?.context?.replay).not.toBe('recorded');
		const replayed = await replayKernel(entries, {
			identity: TEAM_PROVIDER,
			deployment: teamDeployment(),
			ports: {
				...scopedPorts(),
				openHandlerWorker: built.openHandlerWorker,
				serverCall: async (request: unknown) => {
					calls.push(request);
					return {
						result: { success: false, error: { code: 'SERVER_UNAVAILABLE', message: 'No' } },
					};
				},
			},
			membership: {
				mode: 'provider' as const,
				members: new Map([
					[ADA, 'owner'],
					[BEA, 'member'],
				] as const),
				digest: 'team',
			},
			appCheck: () => built.appCheck(),
		} as Parameters<typeof replayKernel>[1]);
		expect(replayed.report.diverged).toBe(false);
		expect(calls).toEqual([]);
	});
});

describe('P7-B4: a refused snapshot (10.5)', () => {
	it('stops team installs and the self install of an offered version with APP_TEAM_STALE, across a change of person, until a snapshot fetched after it settles', async () => {
		const { state, options } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		const bea = await harness.browser(BEA);
		// A revocation the browsers have not heard, then snapshots too large to keep.
		expect(code(await harness.server.call(ADA, 'app-revoke', { ...V1, reason: REASON }))).toBe(
			'ok'
		);
		state.oversized = true;
		await ada.focus();
		await bea.focus();
		const ada1 = await call(ada, 'groceries-item-list');
		expect(ada1.error).toMatchObject({
			code: 'APP_TEAM_STALE',
			suggestion: expect.stringContaining('Reload'),
		});
		expect(code(await call(bea, 'groceries-item-list'))).toBe('APP_TEAM_STALE');
		expect(listed(ada)).toEqual({ palette: false, agent: false });
		expect(await ada.store.get(TEAM_STALE_TABLE, 'personal')).toMatchObject({ person: ADA });
		// A new team install, or a reinstall of an offered self version, waits too.
		expect(code(await installAs(ada.parts.kernel, V1))).toBe('APP_TEAM_STALE');
		// A self version never offered keeps running, its state being this browser's alone.
		const two = await publish(bea, 'Two.');
		expect((await installRow(bea))?.version).toBe(two);
		expect(code(await call(bea, 'groceries-item-list'))).toBe('ok');
		// Offered while the stop stands, its answer lost: it stops from the mark on.
		state.lose.add('app-version-offer');
		expect(code(await call(bea, 'app-publish-team', { artifact: ART, version: two }))).toBe(
			'SERVER_UNAVAILABLE'
		);
		state.lose.clear();
		// Stopped by the mark itself, before any of its commands runs.
		expect((await apps(bea))?.apps.find((app) => app.instance === 'groceries')).toMatchObject({
			state: 'refused',
			error: { code: 'APP_TEAM_STALE' },
		});
		expect(listed(bea)).toEqual({ palette: false, agent: false });
		expect(code(await call(bea, 'groceries-item-list'))).toBe('APP_TEAM_STALE');

		// Another person in the same browser profile, and back: the stop stands while the snapshots are refused.
		const other = await harness.browser(BEA, { store: ada.store });
		await other.focus();
		const back = await harness.browser(ADA, { store: ada.store });
		await back.focus();
		expect(code(await call(back, 'groceries-item-list'))).toBe('APP_TEAM_STALE');

		state.oversized = false;
		await ada.focus();
		// Lifted by a snapshot fetched after the refusal, which shows the revocation.
		expect(await ada.store.get(TEAM_STALE_TABLE, 'personal')).toMatchObject({ lifted: true });
		expect(code(await call(ada, 'groceries-item-list'))).toBe('APP_VERSION_REVOKED');
		expect(await ada.store.get(TEAM_REVOKED_TABLE, KEY)).toBeTruthy();
	});

	it('a self install of a version whose offer’s answer was lost, or whose first snapshot was refused, stops with APP_TEAM_STALE, and runs again once a snapshot settles', async () => {
		const { state, options } = hooks();
		const harness = await installed(options);
		const bea = await harness.browser(BEA);
		const two = await publish(bea, 'Two.');
		state.lose.add('app-version-offer');
		expect(code(await call(bea, 'app-publish-team', { artifact: ART, version: two }))).toBe(
			'SERVER_UNAVAILABLE'
		);
		state.lose.clear();
		// The server committed it; the copy does not show it, and the next snapshot is refused.
		state.oversized = true;
		await bea.focus();
		expect(code(await call(bea, 'groceries-item-list'))).toBe('APP_TEAM_STALE');
		state.oversized = false;
		await bea.focus();
		// Its offer pending, the version runs again (10.5's stop lifted, nothing revoked).
		expect(code(await call(bea, 'groceries-item-list'))).toBe('ok');
		expect(listed(bea)).toEqual({ palette: true, agent: true });
	});

	it('a snapshot fetched before a later refusal does not lift its stop, and each refusal is stamped after the last', async () => {
		const { state, options } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		state.oversized = true;
		await ada.focus();
		const first = await ada.store.get<{ refusedAt: number }>(TEAM_STALE_TABLE, 'personal');
		expect(first).toBeTruthy();
		state.oversized = false;
		// While Ada's refresh fetches, having read the first stop, another tab of hers is refused again.
		const tab = await harness.browser(ADA, { store: ada.store });
		state.duringFetch = async () => {
			state.oversized = true;
			await tab.focus();
			state.oversized = false;
		};
		await ada.focus();
		const second = await ada.store.get<{ refusedAt: number; lifted?: true }>(
			TEAM_STALE_TABLE,
			'personal'
		);
		expect(second?.refusedAt).toBeGreaterThan(first?.refusedAt ?? 0);
		expect(second?.lifted).toBeUndefined();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('APP_TEAM_STALE');
		// A refusal whose clock reads no later than the last stamp is stamped after it.
		const ahead = (first?.refusedAt ?? 0) + 10_000_000;
		await ada.store.batch([
			{ method: 'DELETE', path: `/${TEAM_STALE_TABLE}/personal` },
			{
				method: 'PUT',
				path: `/${TEAM_STALE_TABLE}/personal`,
				body: { ...second, refusedAt: ahead },
			},
		]);
		state.oversized = true;
		await ada.focus();
		expect(
			(await ada.store.get<{ refusedAt: number }>(TEAM_STALE_TABLE, 'personal'))?.refusedAt
		).toBe(ahead + 1);
		// Then a snapshot fetched after it lifts it.
		state.oversized = false;
		await ada.focus();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('ok');
	});

	it('a stop another tab lifted lets this tab run again at its next refresh, though the snapshot is the one it last settled', async () => {
		const { state, options } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		state.oversized = true;
		await ada.focus();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('APP_TEAM_STALE');
		state.oversized = false;
		const tab = await harness.browser(ADA, { store: ada.store });
		await tab.focus();
		expect(code(await call(tab, 'groceries-item-list'))).toBe('ok');
		await ada.focus();
		expect(code(await call(ada, 'groceries-item-list'))).toBe('ok');
		expect(listed(ada)).toEqual({ palette: true, agent: true });
	});

	it('a call running when a stop is lifted finishes, its worker ending after it', async () => {
		const { state, options, hold } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		expect(code(await call(ada, 'groceries-item-add', { name: 'Beans' }))).toBe('ok');
		const held = hold(ADA, 'item-list');
		const running = call<{ items: unknown[] }>(ada, 'groceries-item-list');
		await held.entered;
		state.oversized = true;
		await ada.focus();
		state.oversized = false;
		await ada.focus();
		expect(state.closed).not.toContain(`${ADA}:groceries`);
		held.release();
		expect((await running).data?.items).toEqual([{ name: 'Beans' }]);
		expect(state.closed).toContain(`${ADA}:groceries`);
		expect(code(await call(ada, 'groceries-item-list'))).toBe('ok');
	});

	it('100 team records at their largest settle within phase 6’s bound', async () => {
		const { state, options } = hooks();
		const harness = await installed(options);
		const ada = await harness.browser(ADA);
		const largest = (index: number): TeamVersionV1 => {
			const artifact = `art_${'abcdefghijklmnopqrst'.slice(0, 15)}${String.fromCharCode(97 + Math.floor(index / 20))}aaaa`;
			const version = (index % 20) + 1;
			const at = '2026-12-08T00:00:00.000Z';
			const by = 'p'.repeat(TEAM_LIMITS.byBytes);
			const row: TeamVersionV1 = {
				id: `${artifact}/${version}`,
				workspace: 'personal',
				artifact,
				version,
				digest: `sha256-${'0'.repeat(64)}`,
				changelog: 'c'.repeat(200),
				publishedBy: by,
				audience: 'team',
				approval: { state: 'approved', by, at, selfApproved: true },
				revoked: { by, at, reason: 'r'.repeat(TEAM_LIMITS.reasonChars) },
				at,
				instance: `big-${index}`,
				title: 'Big',
				grants: [],
				commands: [],
				sizes: { files: 1 },
				offeredAt: at,
			};
			// Filled to 10.2's 4 KiB with command names, as a record at its largest holds.
			while (
				canonicalJson({ ...row, commands: [...row.commands, 'x'.repeat(30)] }).length <=
				TEAM_LIMITS.recordBytes
			)
				row.commands.push(`big-${index}-${'x'.repeat(30 - `big-${index}-`.length)}`);
			return row;
		};
		const rows = Array.from({ length: 100 }, (_, index) => largest(index));
		expect(rows.every((row) => canonicalJson(row).length <= TEAM_LIMITS.recordBytes)).toBe(true);
		state.teamVersions.push(...rows);
		await ada.focus();
		const copied = (await ada.store.list<TeamVersionV1>(TEAM_VERSION_TABLE)).data;
		expect(copied.length).toBeGreaterThanOrEqual(100);
		const settled = (await ada.journal.read()).findLast(
			(entry) => entry.command === 'trust-record-settle'
		);
		expect(settled?.result.success).toBe(true);
		expect((settled as { lossy?: boolean } | undefined)?.lossy).toBeFalsy();
	});
});

describe('P7-B2: no agent revokes (T5)', () => {
	it('app-revoke is an owner’s and app-revoke-self a person’s, no builder tool, and the agent interface is refused before any request', async () => {
		expect(OWNER_COMMANDS).toContain('app-revoke');
		expect(HUMAN_COMMANDS).toContain('app-revoke-self');
		for (const name of ['app-revoke', 'app-revoke-self']) expect(BUILDER_TOOLS).not.toContain(name);
		const harness = await installed();
		const ada = await harness.browser(ADA);
		const sent = ada.sent.length;
		expect(
			(await ada.parts.kernel.agent.call('app-revoke', { ...V1, reason: REASON })).error?.code
		).toBe('HUMAN_REQUIRED');
		expect(
			(await ada.parts.kernel.agent.call('app-revoke-self', { ...V1, reason: REASON })).error?.code
		).toBe('HUMAN_REQUIRED');
		expect(ada.sent.length).toBe(sent);
	});
});
