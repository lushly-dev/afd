/**
 * @fileoverview What a person is told when a version of an app made in the builder runs in projects and the one it
 * replaces does not, or the other way (D266, #5776; phase 7 specification, 5.5): it compares with the version it
 * replaces, and it is still true when they publish, install or approve, or they are asked again.
 */

import type { MemoryJournalSink } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
	check,
	codes,
	enter,
	freshKernel,
	kept,
	LEVELS,
	levelsOf,
	make,
	must,
	publish,
	rewrite,
	windowOn,
} from '../../scenarios/app-levels.js';
import { GROCERIES, P7_MEMBER, P7_OWNER, P7_SEEDS } from '../../scenarios/p7-drafts.js';
import { p7Base, type SeededKernel } from '../../scenarios/seeds.js';
import {
	confirmAs,
	installAs,
	seedTeam,
	type TeamBrowserV1,
	type TeamHarnessV1,
} from '../../scenarios/team-harness.js';
import { replayKernel } from '../testing.js';
import type { TeamVersionV1 } from '../trust-records.js';
import type { LoamKernel } from '../types.js';
import { ARTIFACT_TABLE, type StoredAppArtifactV1 } from './records.js';
import { type TeamVersionFilesResultV1, teamBaselineOf } from './team-server.js';

const disposed: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
	for (const each of disposed.splice(0)) await each.dispose();
});

async function seed(): Promise<SeededKernel> {
	const seeded = await p7Base();
	disposed.push(seeded);
	return seeded;
}

const goTo = async (kernel: LoamKernel, project: string) =>
	must(await kernel.call('scope-set', { project }));

const ON = 'This version runs in projects too.';
const OFF = 'This version does not run in projects.';
const CHANGED = { success: false, error: { code: 'APP_LEVELS_CHANGED' } };

describe('D266: what a person is told when a version runs elsewhere than the one it replaces', () => {
	const without = (manifest: string) => manifest.replace(`${LEVELS}\n`, '');
	const levels = (report: Awaited<ReturnType<typeof check>>) =>
		report.warnings.find((each) => each.code === 'APP_LEVELS_CHANGED');

	/** The last question a person answered, as the journal has it. */
	const asked = async (journal: MemoryJournalSink) =>
		(await journal.read())
			.filter((each) => each.command === 'prompt-settle')
			.map((each) => (each.input as { open?: { prompt: string } }).open?.prompt)
			.at(-1);

	it('compares with the version they have installed, and with the newest only when they have none', async () => {
		const { kernel, journal } = await seed();
		const made = await make(kernel, 'Pantry');
		const bare = { 'loam-app.toml': without(made.manifest) };
		const full = { 'loam-app.toml': made.manifest };
		await publish(kernel, made.artifact, made.revision);
		const off = await rewrite(kernel, made.artifact, made.revision, bare);
		expect(levels(off.report)?.message).toContain(OFF);
		await publish(kernel, made.artifact, off.revision);
		// Version 1, which runs in projects, is the one they use, though the newest does not.
		must(await installAs(kernel, { artifact: made.artifact, version: 1 }));
		const on = await rewrite(kernel, made.artifact, off.revision, full);
		expect(codes(on.report).warned).toEqual([]);
		const again = await rewrite(kernel, made.artifact, on.revision, bare);
		expect(levels(again.report)?.message).toContain(OFF);
		// With none installed the newest, version 2, is what a publish follows.
		must(await confirmAs(kernel, 'app-uninstall', { instance: made.instance }));
		expect(codes(await check(kernel, made.artifact)).warned).toEqual([]);
		const last = await rewrite(kernel, made.artifact, again.revision, full);
		expect(levels(last.report)?.message).toContain(ON);
		// An install with nothing to replace says nothing of a change.
		must(await installAs(kernel, { artifact: made.artifact, version: 1 }));
		const question = await asked(journal);
		expect(question).toContain('checked again');
		expect(question).not.toContain('projects');
	});

	it('is no fault, and says only what holds for an app that ran in projects before', async () => {
		const { kernel } = await seed();
		const made = await make(kernel, 'Pantry');
		await publish(kernel, made.artifact, made.revision);
		const shop = await enter(kernel, 'Shop');
		must(await kernel.call(`${made.instance}-keep`, { text: 'shop' }));
		const off = await rewrite(kernel, made.artifact, made.revision, {
			'loam-app.toml': without(made.manifest),
		});
		await publish(kernel, made.artifact, off.revision);
		const on = await rewrite(kernel, made.artifact, off.revision, {
			'loam-app.toml': made.manifest,
		});
		const warning = levels(on.report);
		expect(warning?.message).not.toMatch(/empty|now/);
		expect(warning?.suggestion).toMatch(/^Nothing needs fixing/);
		expect(warning?.suggestion).not.toMatch(/back|remove|undo/);
		await publish(kernel, made.artifact, on.revision);
		// It is not empty there: what it kept in the project was never deleted.
		await goTo(kernel, shop);
		expect((await kept(kernel, made.instance)).note).toBe('shop');
	});

	/** What an owner reads of a waiting offer: what is said of its levels, and the version it is compared with. */
	const waiting = async (owner: TeamBrowserV1, version: number) => {
		const { baseline, report } = must(
			await owner.parts.kernel.call<TeamVersionFilesResultV1>('app-version-files', {
				artifact: GROCERIES.id,
				version,
			})
		);
		return { baseline, warned: levels(report)?.message };
	};

	/** `owner` approves offer `version`, whose review compared it with `baseline`. */
	const approving = async (owner: TeamBrowserV1, version: number, baseline?: number) => {
		await owner.focus();
		// Approvals are in order by their time, so none shares a millisecond with the one before.
		await new Promise((resolve) => setTimeout(resolve, 2));
		return owner.parts.kernel.call('app-publish-approve', {
			artifact: GROCERIES.id,
			version,
			...(baseline === undefined ? {} : { baseline }),
		});
	};

	it('compares a team offer with the last approved version, and a team install with the one installed', async () => {
		const harness: TeamHarnessV1 = await seedTeam(P7_SEEDS['p7-team-approved'] as never);
		disposed.push(harness);
		const bea = await harness.browser(P7_MEMBER);
		const ada = await harness.browser(P7_OWNER);
		const call = async (browser: TeamBrowserV1, command: string, input: unknown) =>
			must(await browser.parts.kernel.call(command, input));
		must(await installAs(ada.parts.kernel, { artifact: GROCERIES.id, version: 1 }));
		const toml = GROCERIES.files['loam-app.toml'] as string;
		// Versions 2 and 3 run in projects and are both offered, while 1 is the last approved.
		let at = GROCERIES.revision;
		const next = async (files: Record<string, string>) => {
			at = (await rewrite(bea.parts.kernel, GROCERIES.id, at, files)).revision;
			await publish(bea.parts.kernel, GROCERIES.id, at);
		};
		const offered = async (version: number) => {
			await call(bea, 'app-publish-team', { artifact: GROCERIES.id, version });
			return (await waiting(ada, version)).warned;
		};
		const approve = async (version: number) => {
			must(await approving(ada, version, (await waiting(ada, version)).baseline));
			await ada.focus();
			must(await installAs(ada.parts.kernel, { artifact: GROCERIES.id, version }));
			return asked(ada.journal);
		};
		await next({ 'loam-app.toml': toml.replace('[view]\n', `${LEVELS}\n[view]\n`) });
		expect(await offered(2)).toContain(ON);
		await next({ 'README.md': 'Three.' });
		expect(await offered(3)).toContain(ON);
		expect(await approve(3)).toContain(ON);
		await next({ 'README.md': 'Four.' });
		expect(await offered(4)).toBeUndefined();
		expect(await approve(4)).not.toContain('This version');
		await next({ 'loam-app.toml': toml });
		expect(await offered(5)).toContain(OFF);
		expect(await approve(5)).toContain(OFF);
		// With 5 revoked, 4 is the one the next follows.
		await call(ada, 'app-revoke', {
			artifact: GROCERIES.id,
			version: 5,
			reason: 'Wrong totals.',
		});
		await bea.focus();
		await next({ 'README.md': 'Six.' });
		expect(await offered(6)).toContain(OFF);
	});

	it('compares an offer with the version approved last, whatever its number, again each time it is read and as an owner approves it', async () => {
		const harness = await seedTeam(P7_SEEDS['p7-team-approved'] as never);
		disposed.push(harness);
		const bea = await harness.browser(P7_MEMBER);
		const ada = await harness.browser(P7_OWNER);
		const toml = GROCERIES.files['loam-app.toml'] as string;
		const both = toml.replace('[view]\n', `${LEVELS}\n[view]\n`);
		let at = GROCERIES.revision;
		// Version 1 is approved and runs in no project; 2 neither; 3 and 4 run in them.
		for (const [version, files] of [
			[2, { 'README.md': 'Two.' }],
			[3, { 'loam-app.toml': both }],
			[4, { 'README.md': 'Four.' }],
			[5, { 'README.md': 'Five.' }],
		] as const) {
			at = (await rewrite(bea.parts.kernel, GROCERIES.id, at, files)).revision;
			await publish(bea.parts.kernel, GROCERIES.id, at);
			must(await bea.parts.kernel.call('app-publish-team', { artifact: GROCERIES.id, version }));
		}
		await ada.focus();
		expect(await waiting(ada, 4)).toEqual({ baseline: 1, warned: expect.stringContaining(ON) });
		// Offer 4 waits as others are approved: what it follows, and so what is said of it, changes.
		must(await approving(ada, 3, 1));
		expect(await waiting(ada, 4)).toEqual({ baseline: 3, warned: undefined });
		must(await approving(ada, 2, 3));
		expect(await waiting(ada, 4)).toEqual({ baseline: 2, warned: expect.stringContaining(ON) });
		// An approved version waits for nobody.
		expect(await waiting(ada, 2)).toEqual({ baseline: undefined, warned: undefined });

		// The review an owner opened beside 3 said nothing, and one of no review at all did not either.
		for (const told of [3, undefined]) {
			const refused = await approving(ada, 4, told);
			expect(refused).toMatchObject({ ...CHANGED, error: { details: { baseline: 2 } } });
			expect(refused.error?.message).toContain(ON.slice(0, -1));
		}
		expect((await waiting(ada, 4)).baseline).toBe(2);
		must(await approving(ada, 4, 2));
		// And the other way: what they were told of is none any more, so only the version to compare with is said.
		expect((await approving(ada, 5, 2)).error?.message).toMatch(/is now 4$/);
	});

	it('refuses an approval whose review compared with another version, though both run in the same places', async () => {
		const harness = await seedTeam(P7_SEEDS['p7-team-approved'] as never);
		disposed.push(harness);
		const bea = await harness.browser(P7_MEMBER);
		const ada = await harness.browser(P7_OWNER);
		let at = GROCERIES.revision;
		for (const [version, readme] of [
			[2, 'Two.'],
			[3, 'Three.'],
		] as const) {
			at = (await rewrite(bea.parts.kernel, GROCERIES.id, at, { 'README.md': readme })).revision;
			await publish(bea.parts.kernel, GROCERIES.id, at);
			must(await bea.parts.kernel.call('app-publish-team', { artifact: GROCERIES.id, version }));
		}
		await ada.focus();
		// Ada opens the review of 3 beside 1, and 2 is approved meanwhile. None of them runs in projects, so what is said
		// of levels is the same beside either. The files are not: the diff they read is not the change they would approve.
		expect(await waiting(ada, 3)).toEqual({ baseline: 1, warned: undefined });
		must(await approving(ada, 2, 1));
		const stale = await approving(ada, 3, 1);
		expect(stale).toMatchObject({ ...CHANGED, error: { details: { baseline: 2 } } });
		expect(stale.error?.message).toMatch(/the version to compare it with is now 2$/);
		expect(await waiting(ada, 3)).toEqual({ baseline: 2, warned: undefined });
		// A revoked one is not compared with either: 1 is the last approved again.
		must(
			await ada.parts.kernel.call('app-revoke', {
				artifact: GROCERIES.id,
				version: 2,
				reason: 'Wrong totals.',
			})
		);
		expect((await approving(ada, 3, 2)).error?.details).toEqual({ baseline: 1 });
		must(
			await ada.parts.kernel.call('app-revoke', {
				artifact: GROCERIES.id,
				version: 1,
				reason: 'Wrong totals.',
			})
		);
		const none = await approving(ada, 3, 1);
		expect(none.error?.message).toContain('there is none to compare it with');
		expect(none.error?.details?.baseline).toBeUndefined();
		must(await approving(ada, 3));
	});

	it('names one version an offer follows: the last approved by its time, never a revoked one or another app’s', () => {
		const version = (number: number, at?: string, more: Partial<TeamVersionV1> = {}) =>
			({
				artifact: 'art',
				version: number,
				approval: at === undefined ? { state: 'pending' } : { state: 'approved', by: 'ada', at },
				...more,
			}) as TeamVersionV1;
		const rows = [
			version(1),
			version(2, '2026-12-08T10:00:00.000Z'),
			version(3, '2026-12-08T09:00:00.000Z'),
			version(4, '2026-12-08T11:00:00.000Z', { revoked: { by: 'ada', at: '', reason: 'r' } }),
			version(5, '2026-12-08T13:00:00.000Z', { artifact: 'else' }),
		];
		expect(teamBaselineOf(rows, 'art')?.version).toBe(2);
		expect(teamBaselineOf([...rows, version(6, '2026-12-08T10:00:00.000Z')], 'art')?.version).toBe(
			6
		);
		expect(teamBaselineOf([version(1)], 'art')).toBeUndefined();
	});
});

describe('D266: the version in use changed since the person was told', () => {
	/** Version 1 runs in projects and version 2, the one in use, does not. The draft is 2's, at `revision`. */
	async function two(kernel: LoamKernel) {
		const made = await make(kernel, 'Pantry');
		await publish(kernel, made.artifact, made.revision);
		const off = await rewrite(kernel, made.artifact, made.revision, {
			'loam-app.toml': made.manifest.replace(`${LEVELS}\n`, ''),
		});
		await publish(kernel, made.artifact, off.revision);
		return { ...made, revision: off.revision };
	}
	const versions = async (kernel: LoamKernel, artifact: string) =>
		must(await kernel.call<{ versions: unknown[] }>('app-version-list', { artifact })).versions
			.length;

	it('refuses the person’s own publish once, saying what changes now, and publishes the next', async () => {
		const { kernel, store } = await seed();
		const { artifact, instance, revision } = await two(kernel);
		const next = await rewrite(kernel, artifact, revision, { 'README.md': 'Three.' });
		expect(codes(next.report).warned).toEqual([]);
		must(await installAs(kernel, { artifact, version: 1 }));
		const input = { artifact, revision: next.revision, changelog: 'Three.' };
		const told = (levelsChanged: boolean) => ({ ...input, levelsChanged });
		// Saying nothing of it says no more than that nothing changed.
		for (const each of [input, told(false)])
			expect(await kernel.call('app-publish', each)).toMatchObject(CHANGED);
		const refused = await kernel.call('app-publish', input);
		expect(refused.error).toMatchObject({
			message: expect.stringContaining(OFF),
			// What to send, since the same call is refused each time.
			suggestion: 'If that is right, publish it again with levelsChanged: true',
			details: { levelsChanged: true },
		});
		expect(await versions(kernel, artifact)).toBe(2);
		expect(await levelsOf(kernel, instance)).toEqual(['workspace', 'project']);
		// The draft's check says it from here.
		const row = await store?.get<StoredAppArtifactV1>(ARTIFACT_TABLE, artifact);
		const said = row?.check?.warnings.filter((each) => each.code === 'APP_LEVELS_CHANGED');
		expect(said).toMatchObject([{ message: `${refused.error?.message.split('published. ')[1]}.` }]);
		must(await kernel.call('app-publish', told(true)));
		expect(await levelsOf(kernel, instance)).toEqual(['workspace']);

		// And the other way: they were told of a change that is none any more.
		must(await installAs(kernel, { artifact, version: 1 }));
		const last = await rewrite(kernel, artifact, next.revision, { 'README.md': 'Four.' });
		expect(codes(last.report).warned).toEqual(['APP_LEVELS_CHANGED']);
		must(await installAs(kernel, { artifact, version: 2 }));
		const again = { artifact, revision: last.revision, changelog: 'Four.' };
		const same = await kernel.call('app-publish', { ...again, levelsChanged: true });
		expect(same).toMatchObject(CHANGED);
		expect(same.error?.message).toContain('the same places');
		expect(same.error?.suggestion).toMatch(/with levelsChanged: false$/);
		must(await kernel.call('app-publish', again));
	});

	it('goes by what the publishing window showed, whatever another window checked since', async () => {
		const seeded = await seed();
		const { artifact, instance, revision } = await two(seeded.kernel);
		const next = await rewrite(seeded.kernel, artifact, revision, { 'README.md': 'Three.' });
		// This window showed no change. Another goes back to version 1 and checks the draft again, which says one now.
		expect(codes(next.report).warned).toEqual([]);
		const { kernel: other } = await windowOn(seeded);
		disposed.push(other);
		must(await installAs(other, { artifact, version: 1 }));
		expect(codes(await check(other, artifact)).warned).toEqual(['APP_LEVELS_CHANGED']);
		const input = { artifact, revision: next.revision, changelog: 'Three.' };
		const refused = await seeded.kernel.call('app-publish', { ...input, levelsChanged: false });
		expect(refused).toMatchObject(CHANGED);
		expect(refused.error?.message).toContain(OFF);
		expect(await versions(seeded.kernel, artifact)).toBe(2);
		must(await seeded.kernel.call('app-publish', { ...input, levelsChanged: true }));
		expect(await levelsOf(seeded.kernel, instance)).toEqual(['workspace']);
	});

	it('refuses the publish a person confirmed for an agent, and the agent’s next call asks them again', async () => {
		const { kernel, journal, options } = await freshKernel();
		disposed.push(kernel);
		const { artifact, revision } = await two(kernel);
		const next = await rewrite(kernel, artifact, revision, { 'README.md': 'Three.' });
		const ask = (at = next.revision) =>
			kernel.agent.call('app-publish', {
				artifact,
				revision: at,
				changelog: 'Three.',
			});
		type Row = { id: string; confirmation?: { prompt: string; state: string } };
		const open = async () => {
			const { notifications } = must(
				await kernel.call<{ notifications: Row[] }>('notification-list', {})
			);
			return notifications.find((each) => each.confirmation?.state === 'pending') as Row;
		};
		const confirm = async (row: Row) => {
			must(await kernel.call('notification-act', { notification: row.id, answer: 'confirm' }));
			// The run it approved, as the journal has it.
			return (await journal.read()).filter((each) => each.command === 'app-publish').at(-1)?.result;
		};
		expect((await ask()).success).toBe(false);
		const first = await open();
		expect(first.confirmation?.prompt).not.toContain('This version');
		must(await installAs(kernel, { artifact, version: 1 }));
		expect(await confirm(first)).toMatchObject(CHANGED);
		expect(await versions(kernel, artifact)).toBe(2);
		// The same call: a new question, which says it, and never the refusal it stored.
		expect((await ask()).error?.code).toBe('CONFIRMATION_PENDING');
		const second = await open();
		expect(second.confirmation?.prompt).toContain(OFF);
		expect(await confirm(second)).toMatchObject({ success: true });
		expect(await versions(kernel, artifact)).toBe(3);
		// What counts is the question they answered, which knew more here than the draft's check.
		const last = await rewrite(kernel, artifact, next.revision, { 'README.md': 'Four.' });
		expect(codes(last.report).warned).toEqual([]);
		must(await installAs(kernel, { artifact, version: 1 }));
		expect((await ask(last.revision)).error?.code).toBe('CONFIRMATION_PENDING');
		const third = await open();
		expect(third.confirmation?.prompt).toContain(OFF);
		expect(await confirm(third)).toMatchObject({ success: true });
		expect(await versions(kernel, artifact)).toBe(4);
		expect((await replayKernel(await journal.read(), options)).report.diverged).toBe(false);
	});

	/** `app-install` at the palette, each question it asks answered by `answer`: what they said, and the call's result. */
	async function installing(
		kernel: LoamKernel,
		input: unknown,
		answer: (question: number) => Promise<'confirm' | 'cancel'>
	) {
		const asked: Array<{ prompt: string; changed: boolean }> = [];
		let done = false;
		const running = kernel.call('app-install', input).finally(() => {
			done = true;
		});
		const seen = new Set<string>();
		for (let tries = 0; tries < 2000 && !done; tries++) {
			const { overlays } = must(
				await kernel.call<{
					overlays: Array<{
						overlayId: string;
						kind: string;
						for?: { prompt?: string; preview?: { changed?: boolean } };
						prompt?: string;
					}>;
				}>('overlay-list')
			);
			const shown = overlays.find((each) => each.kind === 'prompt' && !seen.has(each.overlayId));
			if (shown) {
				seen.add(shown.overlayId);
				asked.push({
					prompt: JSON.stringify(shown),
					changed: shown.for?.preview?.changed === true,
				});
				const result = await answer(asked.length);
				await kernel.call('overlay-dismiss', { overlayId: shown.overlayId, result });
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		return { asked, result: await running };
	}

	it('shows an install’s review again when another window installed another version meanwhile, and installs nothing before the answer', async () => {
		const seeded = await seed();
		const { artifact, instance, revision } = await two(seeded.kernel);
		const next = await rewrite(seeded.kernel, artifact, revision, { 'README.md': 'Three.' });
		await publish(seeded.kernel, artifact, next.revision);
		const other = (await windowOn(seeded)).kernel;
		disposed.push(other);
		// Version 3, in use, and version 2 both run in no project, until the other window installs 1, which runs in them.
		const inUse = async () => {
			const third = (await windowOn(seeded)).kernel;
			disposed.push(third);
			return levelsOf(third, instance);
		};
		const change = async (question: number) => {
			if (question === 1) must(await installAs(other, { artifact, version: 1 }));
			else expect(await inUse()).toEqual(['workspace', 'project']);
		};
		const declined = await installing(seeded.kernel, { artifact, version: 2 }, async (question) => {
			await change(question);
			return question === 1 ? 'confirm' : 'cancel';
		});
		expect(declined.asked.map((each) => each.changed)).toEqual([false, true]);
		expect(declined.asked[0]?.prompt).not.toContain('This version');
		expect(declined.asked[1]?.prompt).toContain(OFF);
		expect(declined.result.error?.code).toBe('CONFIRMATION_DECLINED');
		expect(await inUse()).toEqual(['workspace', 'project']);

		const accepted = await installing(
			seeded.kernel,
			{ artifact, version: 2 },
			async () => 'confirm'
		);
		expect(accepted.asked).toHaveLength(1);
		expect(accepted.asked[0]?.prompt).toContain(OFF);
		must(accepted.result);
		expect(await inUse()).toEqual(['workspace']);
	});

	it('replays an install whose review was shown twice', async () => {
		const { kernel, journal, options } = await freshKernel();
		disposed.push(kernel);
		const { artifact, instance, revision, manifest } = await two(kernel);
		const on = await rewrite(kernel, artifact, revision, { 'loam-app.toml': manifest });
		const { asked, result } = await installing(
			kernel,
			{ artifact, version: 2 },
			async (question) => {
				// Its maker publishes a version that runs in projects while the review is open.
				if (question === 1) await publish(kernel, artifact, on.revision);
				return 'confirm';
			}
		);
		expect(asked).toHaveLength(2);
		expect(result).toMatchObject({ success: true, data: { version: 2 } });
		expect(await levelsOf(kernel, instance)).toEqual(['workspace']);
		expect((await replayKernel(await journal.read(), options)).report.diverged).toBe(false);
	});
});
