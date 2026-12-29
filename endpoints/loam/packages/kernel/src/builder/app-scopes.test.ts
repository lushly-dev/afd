/**
 * @fileoverview An app made in the builder, in two projects and outside them (D266, #5776; phase 7 specification, 5.5):
 * its memory, its place in its events and its preview are one scope's, and a port is one version's.
 */

import { type CommandResult, failure } from '@lushly-dev/afd-core';
import type { ScopeV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
	answerOf,
	enter,
	freshKernel,
	kept,
	LEVELS,
	leave,
	make,
	memory,
	must,
	publish,
	rewrite,
	windowOn,
} from '../../scenarios/app-levels.js';
import { P7_MEMBER, P7_SEEDS } from '../../scenarios/p7-drafts.js';
import { p7Base, type SeededKernel } from '../../scenarios/seeds.js';
import { confirmAs, installAs, seedTeam } from '../../scenarios/team-harness.js';
import { HANDLER_SCOPES_KEPT } from '../apps/handler-frame.js';
import { createAppPort } from '../apps/port.js';
import { NOTIFICATION_TABLE } from '../scope/phase4-records.js';
import type { AppPort, LoamKernel } from '../types.js';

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
const code = (result: CommandResult<unknown>) => (result.success ? 'ok' : result.error?.code);
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('D266: what an app holds in memory', () => {
	it('is one scope’s: a project finds neither another’s nor what was held outside them, nor how often it was called', async () => {
		const { kernel } = await seed();
		const { artifact, instance, revision } = await make(kernel, 'Pantry');
		await publish(kernel, artifact, revision);
		must(await kernel.call(`${instance}-keep`, { text: 'outside' }));
		const shop = await enter(kernel, 'Shop');
		expect(await memory(kernel, instance)).toEqual({ held: null, id: `${instance}-1` });
		must(await kernel.call(`${instance}-keep`, { text: 'shop' }));
		await enter(kernel, 'Studio');
		expect(await memory(kernel, instance)).toEqual({ held: null, id: `${instance}-1` });
		// Each is still there where it was held.
		await goTo(kernel, shop);
		expect((await memory(kernel, instance)).held).toBe('shop');
		await leave(kernel);
		expect((await memory(kernel, instance)).held).toBe('outside');
	});

	it('goes with the worker of the scope used longest ago, never one with a call running, and what is stored stays', async () => {
		let open = 0;
		let entered = () => {};
		let release = () => {};
		let hold = false;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const made = await freshKernel((start) => async (instance, source, options) => {
			const frame = await start(instance, source, options);
			open++;
			let closed = false;
			return {
				ready: frame.ready,
				onRequest: (handler) => frame.onRequest(handler),
				async call(request, signal, onRequest) {
					if (hold && request.command === 'memory') {
						hold = false;
						entered();
						await gate;
					}
					return frame.call(request, signal, onRequest);
				},
				close() {
					if (!closed) open--;
					closed = true;
					frame.close();
				},
			};
		});
		disposed.push(made.kernel);
		const { kernel } = made;
		const { artifact, instance, revision } = await make(kernel, 'Pantry');
		await publish(kernel, artifact, revision);
		const first = await enter(kernel, 'First');
		must(await kernel.call(`${instance}-keep`, { text: 'first' }));
		hold = true;
		const running = memory(kernel, instance);
		await inside;
		const later: string[] = [];
		for (let at = 0; at < HANDLER_SCOPES_KEPT + 1; at++) {
			later.push(await enter(kernel, `Later ${at}`));
			must(await kernel.call(`${instance}-keep`, { text: `later ${at}` }));
		}
		// The first project's worker is the oldest, and still answers the call it has.
		release();
		expect((await running).held).toBe('first');
		expect(open).toBe(HANDLER_SCOPES_KEPT);
		await goTo(kernel, first);
		expect(await memory(kernel, instance)).toEqual({ held: null, id: `${instance}-1` });
		expect((await kept(kernel, instance)).note).toBe('first');
		expect(open).toBe(HANDLER_SCOPES_KEPT);
		// The one used last before it kept what it held.
		await goTo(kernel, later.at(-1) as string);
		expect((await memory(kernel, instance)).held).toBe(`later ${HANDLER_SCOPES_KEPT}`);
	});
});

describe('D266: a port of a version that is no longer the one installed', () => {
	/** What each way in from a port answers, and how many events it has heard. */
	function through(port: AppPort, scope: ScopeV1) {
		const surface = port.surface({ scope });
		let heard = 0;
		port.onBusEvent(() => {
			heard++;
		});
		return {
			heard: () => heard,
			async answers() {
				const stored = await port.store?.get('note').then(
					() => 'ok',
					(cause: { code?: string }) => cause.code
				);
				const written = await port.store?.put('note', 'late').then(
					() => 'ok',
					(cause: { code?: string }) => cause.code
				);
				return [
					code(await port.call('kept', {})),
					code(await surface.call('kept', {})),
					code(await port.call('event-list', {})),
					stored,
					written,
				];
			},
		};
	}
	const every = (answer: string) => Array.from({ length: 5 }, () => answer);

	it('reaches nothing after an update, a removal and a new install of the same version, and hears no event', async () => {
		const { kernel } = await seed();
		const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, true);
		await publish(kernel, artifact, revision);
		const scope = { workspace: 'personal' };
		const first = kernel.appPort(instance);
		const old = through(first, scope);
		expect(await old.answers()).toEqual(every('ok'));
		const keep = async (text: string) => {
			must(await kernel.call(`${instance}-keep`, { text }));
			await kernel.call('shell-info-get');
			await settled();
		};
		await keep('one');
		const before = old.heard();
		expect(before).toBeGreaterThan(0);

		const next = await rewrite(kernel, artifact, revision, { 'README.md': 'Two.' });
		await publish(kernel, artifact, next.revision);
		expect(await old.answers()).toEqual(every('APP_VERSION_NOT_FOUND'));
		expect(kernel.appPort(instance)).not.toBe(first);
		const second = through(kernel.appPort(instance), scope);
		await keep('two');
		expect(old.heard()).toBe(before);
		expect(second.heard()).toBeGreaterThan(0);
		expect((await kept(kernel, instance)).note).toBe('two');

		must(await confirmAs(kernel, 'app-uninstall', { instance }));
		expect(await second.answers()).toEqual(every('APP_VERSION_NOT_FOUND'));
		expect(() => kernel.appPort(instance)).toThrow();
		must(await installAs(kernel, { artifact, version: 2 }));
		expect(await second.answers()).toEqual(every('APP_VERSION_NOT_FOUND'));
		// And one nothing asked of while its version was away.
		const third = through(kernel.appPort(instance), scope);
		must(await confirmAs(kernel, 'app-uninstall', { instance }));
		must(await installAs(kernel, { artifact, version: 2 }));
		expect(await third.answers()).toEqual(every('APP_VERSION_NOT_FOUND'));
		// Nothing a late port wrote reached the store.
		expect((await kept(kernel, instance)).note).toBeNull();
	});

	it('reaches nothing once its version is revoked, its store among the rest, and the page has no port to hold', async () => {
		const harness = await seedTeam(P7_SEEDS['p7-team-approved'] as never);
		disposed.push(harness);
		const { kernel } = (await harness.browser(P7_MEMBER)).parts;
		const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, true);
		await publish(kernel, artifact, revision);
		const port = through(kernel.appPort(instance), { workspace: 'personal' });
		expect(await port.answers()).toEqual(every('ok'));
		must(await kernel.call('app-revoke-self', { artifact, version: 1, reason: 'Wrong totals.' }));
		expect(await port.answers()).toEqual(every('APP_VERSION_REVOKED'));
		expect(() => kernel.appPort(instance)).toThrow();
	});

	it('reaches nothing after an update in another window, which it learns from any way in, and its view stays', async () => {
		const seeded = await seed();
		const { artifact, instance, revision } = await make(seeded.kernel, 'Pantry', undefined, true);
		await publish(seeded.kernel, artifact, revision);
		const window = async () => {
			const { kernel, open } = await windowOn(seeded);
			disposed.push(kernel);
			must(await kernel.call('app-open', { instance }));
			return { kernel, port: kernel.appPort(instance), open };
		};
		const scope = { workspace: 'personal' };
		const active = async (kernel: LoamKernel) =>
			must(await kernel.call<{ active: string | null }>('app-list', {})).active;
		const ways: Record<string, (port: AppPort) => Promise<unknown>> = {
			'a call': (port) => port.call('kept', {}),
			'a surface’s call': (port) => port.surface({ scope }).call('kept', {}),
			'its store': async (port) => port.store?.get('note').catch(() => {}),
		};
		const windows = await Promise.all(Object.keys(ways).map(() => window()));
		const ports = windows.map((each) => through(each.port, scope));
		for (const port of ports) expect(await port.answers()).toEqual(every('ok'));
		expect(windows.map((each) => each.open())).toEqual([1, 1, 1]);

		const next = await rewrite(seeded.kernel, artifact, revision, { 'README.md': 'Two.' });
		await publish(seeded.kernel, artifact, next.revision);
		for (const [at, way] of Object.entries(ways).entries()) {
			const each = windows[at] as (typeof windows)[number];
			await way[1](each.port);
			// Any one of them ends it there: its worker is closed, and the page is told there is no port to hold.
			expect(each.open(), way[0]).toBe(0);
			expect(() => each.kernel.appPort(instance), way[0]).toThrow();
			expect(await ports[at]?.answers(), way[0]).toEqual(every('APP_VERSION_NOT_FOUND'));
			// Its view is not taken from the person who may be typing in it.
			expect(await active(each.kernel), way[0]).toBe(instance);
		}
		expect((await kept(seeded.kernel, instance)).note).toBe('late');
	});

	it('leaves main once another window removed it, unlike one it replaced', async () => {
		const seeded = await seed();
		const { artifact, instance, revision } = await make(seeded.kernel, 'Pantry', undefined, true);
		await publish(seeded.kernel, artifact, revision);
		const { kernel, open } = await windowOn(seeded);
		disposed.push(kernel);
		must(await kernel.call('app-open', { instance }));
		const port = through(kernel.appPort(instance), { workspace: 'personal' });
		expect(await port.answers()).toEqual(every('ok'));
		must(await confirmAs(seeded.kernel, 'app-uninstall', { instance }));
		expect(await port.answers()).toEqual(every('APP_VERSION_NOT_FOUND'));
		expect(open()).toBe(0);
		expect(() => kernel.appPort(instance)).toThrow();
		expect(must(await kernel.call<{ active: string | null }>('app-list', {})).active).toBeNull();
	});

	it('is one install’s: the same version installed again in another window is another one', async () => {
		const seeded = await seed();
		const { artifact, instance, revision } = await make(seeded.kernel, 'Pantry', undefined, true);
		await publish(seeded.kernel, artifact, revision);
		must(await seeded.kernel.call(`${instance}-keep`, { text: 'one' }));
		const { kernel, open } = await windowOn(seeded);
		disposed.push(kernel);
		must(await kernel.call(`${instance}-keep`, { text: 'held' }));
		expect((await memory(kernel, instance)).held).toBe('held');
		const port = through(kernel.appPort(instance), { workspace: 'personal' });
		must(await confirmAs(seeded.kernel, 'app-uninstall', { instance }));
		must(await installAs(seeded.kernel, { artifact, version: 1 }));
		// Its command, by its own window's shell, first: its worker still holds what the uninstall deleted.
		expect(code(await kernel.call(`${instance}-memory`, {}))).toBe('APP_VERSION_NOT_FOUND');
		expect(open()).toBe(0);
		expect(await port.answers()).toEqual(every('APP_VERSION_NOT_FOUND'));
		expect((await kept(seeded.kernel, instance)).note).toBeNull();
	});

	it('is told its own version was revoked, whichever version is installed, and what replaced it runs on', async () => {
		const harness = await seedTeam(P7_SEEDS['p7-team-approved'] as never);
		disposed.push(harness);
		const browser = await harness.browser(P7_MEMBER);
		const { kernel } = browser.parts;
		const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, true);
		await publish(kernel, artifact, revision);
		must(await kernel.call('app-open', { instance }));
		const first = kernel.appPort(instance);
		const old = through(first, { workspace: 'personal' });
		// Another tab of theirs, which hears of neither until its port is asked.
		const tab = (await harness.browser(P7_MEMBER, { store: browser.store })).parts.kernel;
		must(await tab.call('app-open', { instance }));
		const there = through(tab.appPort(instance), { workspace: 'personal' });

		const next = await rewrite(kernel, artifact, revision, { 'README.md': 'Two.' });
		await publish(kernel, artifact, next.revision);
		expect(await old.answers()).toEqual(every('APP_VERSION_NOT_FOUND'));
		must(await kernel.call('app-revoke-self', { artifact, version: 1, reason: 'Wrong totals.' }));
		expect((await first.stopped?.())?.error?.code).toBe('APP_VERSION_REVOKED');
		expect(await old.answers()).toEqual(every('APP_VERSION_REVOKED'));
		const active = async (of: LoamKernel) =>
			must(await of.call<{ active: string | null }>('app-list', {})).active;
		expect(await active(kernel)).toBe(instance);
		expect(await kernel.appPort(instance).stopped?.()).toBeUndefined();
		expect(code(await kernel.call(`${instance}-kept`, {}))).toBe('ok');

		expect(await active(tab)).toBe(instance);
		expect(await there.answers()).toEqual(every('APP_VERSION_REVOKED'));
		expect(await active(tab)).toBeNull();
	});

	it.each(['this window', 'another window'])(
		'of a deleted app never ends a new one with its name, made in %s',
		async (where) => {
			const seeded = await seed();
			const old = await make(seeded.kernel, 'Pantry', undefined, true);
			await publish(seeded.kernel, old.artifact, old.revision);
			const port = seeded.kernel.appPort(old.instance);
			let { kernel } = seeded;
			if (where === 'another window') {
				({ kernel } = await windowOn(seeded));
				disposed.push(kernel);
			}
			must(await confirmAs(kernel, 'app-artifact-delete', { artifact: old.artifact }));
			const made = await make(kernel, 'Pantry', undefined, true);
			expect([made.instance, made.artifact === old.artifact]).toEqual([old.instance, false]);
			await publish(kernel, made.artifact, made.revision);
			must(await kernel.call('app-open', { instance: made.instance }));
			const now = kernel.appPort(made.instance);

			expect(await through(port, { workspace: 'personal' }).answers()).toEqual(
				every('APP_VERSION_NOT_FOUND')
			);
			expect(must(await kernel.call<{ active: string | null }>('app-list', {})).active).toBe(
				made.instance
			);
			expect(kernel.appPort(made.instance)).toBe(now);
			must(await kernel.call(`${made.instance}-keep`, { text: 'new' }));
			expect((await kept(kernel, made.instance)).note).toBe('new');
		}
	);

	it.each(['its port', 'its command', 'revoking it there'])(
		'says one thing everywhere once its version is revoked after another window replaced it, learned from %s',
		async (way) => {
			const harness = await seedTeam(P7_SEEDS['p7-team-approved'] as never);
			disposed.push(harness);
			const browser = await harness.browser(P7_MEMBER);
			const { kernel } = browser.parts;
			const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, true);
			await publish(kernel, artifact, revision);
			const tab = (await harness.browser(P7_MEMBER, { store: browser.store })).parts.kernel;
			must(await tab.call('app-open', { instance }));
			const port = tab.appPort(instance);
			const shown = async () => {
				const listed = must(await tab.call<{ active: string | null }>('app-list', {}));
				const app = must(await tab.call<{ error?: { code: string } }>('app-get', { instance }));
				return [listed.active, app.error?.code];
			};
			const said = async () => [
				code(await port.call('kept', {})),
				(await port.stopped?.())?.error?.code,
				code(await tab.call(`${instance}-kept`, {})),
				...(await shown()),
			];
			const next = await rewrite(kernel, artifact, revision, { 'README.md': 'Two.' });
			await publish(kernel, artifact, next.revision);
			const replaced = 'APP_VERSION_NOT_FOUND';
			await port.call('kept', {});
			expect(await said()).toEqual([replaced, replaced, replaced, instance, replaced]);

			must(
				await (way === 'revoking it there' ? tab : kernel).call('app-revoke-self', {
					artifact,
					version: 1,
					reason: 'Wrong totals.',
				})
			);
			if (way === 'its port') await port.call('kept', {});
			else if (way === 'its command') await tab.call(`${instance}-kept`, {});
			const revoked = 'APP_VERSION_REVOKED';
			// What the page reads first is right too, before anything else asks the store.
			expect(await shown()).toEqual([null, revoked]);
			expect(await said()).toEqual([revoked, revoked, revoked, null, revoked]);
		}
	);

	it('hears no event once another window took its place, nor one on its way when it stopped listening', async () => {
		let gone = false;
		const refusal = failure({ code: 'APP_VERSION_NOT_FOUND', message: 'Gone.' });
		let tell = (_hint: unknown) => {};
		const { port } = createAppPort({
			record: { instance: 'pantry', kind: 'view', scopeLevels: ['workspace'] },
			manifest: { plugin: { id: 'pantry' } },
			ports: {},
			host: {
				scope: {},
				onBusEvent: (_instance: string, listener: (hint: unknown) => void) => {
					tell = listener;
					return () => {};
				},
			},
			granted: new Set(['events']),
			stopped: async () => (gone ? refusal : undefined),
		} as unknown as Parameters<typeof createAppPort>[0]);
		const heard: unknown[] = [];
		const off = port.onBusEvent((hint) => heard.push(hint.cursor));
		tell({ cursor: 'one' });
		tell({ cursor: 'two' });
		await settled();
		expect(heard).toEqual(['one', 'two']);
		// One on its way when the listener is taken off, as a surface left for another project's is, is not heard.
		tell({ cursor: 'late' });
		off();
		await settled();
		expect(heard).toEqual(['one', 'two']);
		port.onBusEvent((hint) => heard.push(hint.cursor));
		gone = true;
		tell({ cursor: 'three' });
		await settled();
		expect(heard).toEqual(['one', 'two']);
	});
});

describe('D266: what an app is told of what it opened', () => {
	type Opened = { overlays: Array<{ overlayId: string; input: { message?: string } }> };

	it('is what it opened where it is called, in each command that says so, and in a preview of it', async () => {
		const { kernel, store } = await seed();
		// It ran in no project when it opened the first.
		const old = await make(kernel, 'Pantry', (manifest) => manifest.replace(`${LEVELS}\n`, ''));
		await publish(kernel, old.artifact, old.revision);
		const { instance, artifact } = old;
		const port = () => kernel.appPort(instance);
		const toast = async (message: string) =>
			must(await port().call<{ overlayId: string }>('toast-show', { message, sticky: true }))
				.overlayId;
		const messages = (opened: CommandResult<unknown>) =>
			(must(opened) as Opened).overlays.map((each) => each.input.message);
		/** What its handler, its port and a surface of it are told. */
		const told = async (options?: { copy: 'preview' }) =>
			messages(answerOf(await kernel.call(`${instance}-call`, { name: 'overlay-list' }, options)));
		const outside = await toast('outside');
		expect(await told()).toEqual(['outside']);

		const shop = await enter(kernel, 'Shop');
		const next = await rewrite(kernel, artifact, old.revision, {
			'loam-app.toml': old.manifest.replace('[view]\n', `${LEVELS}\n[view]\n`),
		});
		must(await kernel.call('app-preview', { artifact, revision: next.revision }));
		expect(await told({ copy: 'preview' })).toEqual(['outside']);
		await publish(kernel, artifact, next.revision);
		expect(await told()).toEqual([]);
		const inShop = await toast('shop');
		expect(await told()).toEqual(['shop']);
		// A preview runs outside the project, so it hears of nothing opened in it.
		expect(await told({ copy: 'preview' })).toEqual(['outside']);
		const surface = port().surface({ scope: { workspace: 'personal', project: shop } });
		for (const way of [port(), surface]) {
			expect(messages(await way.call('overlay-list'))).toEqual(['shop']);
			expect(code(await way.call('overlay-dismiss', { overlayId: outside }))).toBe(
				'OVERLAY_NOT_FOUND'
			);
		}
		// Its person sees both, and the app dismisses its own here.
		expect(messages(await kernel.call('overlay-list'))).toEqual(['outside', 'shop']);
		must(await port().call('overlay-dismiss', { overlayId: inShop }));

		// The confirmations it raised, as they are kept, its person's as the toasts above are.
		const person = (await store?.list<{ person: string }>(NOTIFICATION_TABLE))?.data[0]?.person;
		const raise = (id: string, scope: ScopeV1) =>
			store?.create(NOTIFICATION_TABLE, {
				id,
				workspace: 'personal',
				person,
				kind: 'confirmation',
				title: 'Asked',
				createdAt: 1,
				scope,
				ckey: id,
				cbucket: `app:${instance}`,
				confirmation: {
					command: `${instance}-keep`,
					state: 'pending',
					expiresAt: Number.MAX_SAFE_INTEGER,
				},
			} as never);
		const asked = ['ntf_aaaaaaaaaaaaaaaa', 'ntf_bbbbbbbbbbbbbbbb'] as const;
		await raise(asked[0], { workspace: 'personal' });
		await raise(asked[1], { workspace: 'personal', project: shop });
		const waiting = async () =>
			must(
				await port().call<{ confirmations: Array<{ notification: string }> }>(
					'confirmation-list',
					{}
				)
			).confirmations.map((each) => each.notification);
		expect(await waiting()).toEqual([asked[1]]);
		for (const name of ['confirmation-get', 'confirmation-withdraw'])
			expect(code(await port().call(name, { notification: asked[0] })), name).toBe(
				'NOTIFICATION_NOT_FOUND'
			);
		expect(code(await port().call('confirmation-get', { notification: asked[1] }))).toBe('ok');

		await leave(kernel);
		expect(await waiting()).toEqual([asked[0]]);
		expect(await told()).toEqual(['outside']);
		must(await port().call('overlay-dismiss', { overlayId: outside }));
	});
});

describe('D266: an app’s place in its events', () => {
	it('is one project’s, so neither a cursor nor what it replaced tells of another, and the one outside is kept', async () => {
		const { kernel } = await seed();
		const old = await make(
			kernel,
			'Pantry',
			(manifest) => manifest.replace(`${LEVELS}\n`, ''),
			true
		);
		await publish(kernel, old.artifact, old.revision);
		type Listed = { events: Array<{ seq?: number }>; cursor: string };
		const port = () => kernel.appPort(old.instance);
		const list = async (input: object = {}) => must(await port().call<Listed>('event-list', input));
		const ack = async (cursor: string) =>
			must(await port().call<{ previous: string | null }>('event-ack', { cursor }));
		const keep = async (times: number) => {
			for (let at = 0; at < times; at++)
				must(await kernel.call(`${old.instance}-keep`, { text: `${at}` }));
		};
		await keep(3);
		const outside = (await list()).cursor;
		expect(await ack(outside)).toMatchObject({ previous: null });

		// Its maker turns projects on: the place it kept outside them is still its place there.
		const next = await rewrite(kernel, old.artifact, old.revision, {
			'loam-app.toml': old.manifest.replace('[view]\n', `${LEVELS}\n[view]\n`),
		});
		await publish(kernel, old.artifact, next.revision);
		const since = await list({ since: 'acked' });
		expect(since.events.every((each) => (each.seq ?? 0) > Number(outside.slice(3)))).toBe(true);
		const placed = (await list()).cursor;
		await ack(placed);

		const at = (listed: Listed) => Number(listed.cursor.slice(3));
		const shop = await enter(kernel, 'Shop');
		const quiet = await list();
		await keep(1);
		const one = await list();
		const step = at(one) - at(quiet);
		expect(step).toBeGreaterThan(0);
		// It starts its own count: what it did outside a project adds nothing to it.
		expect(at(one)).toBeLessThan(Number(outside.slice(3)));
		expect(await ack(one.cursor)).toMatchObject({ previous: null });

		await enter(kernel, 'Studio');
		const empty = await list();
		await keep(5);
		expect(at(await list()) - at(empty)).toBe(step * 5);
		expect(await ack((await list()).cursor)).toMatchObject({ previous: null });

		await goTo(kernel, shop);
		// Five calls in the other project moved nothing here.
		expect(at(await list({ since: 'acked' })) - at(one)).toBe(0);
		expect(await ack(one.cursor)).toMatchObject({ previous: one.cursor });

		// Outside a project it reads what it did in both, as any app at both levels does.
		await leave(kernel);
		expect(at(await list()) - Number(placed.slice(3))).toBeGreaterThanOrEqual(step * 6);
	});

	it('hears in a project of that project’s alone', async () => {
		const { kernel } = await seed();
		const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, true);
		await publish(kernel, artifact, revision);
		const shop = await enter(kernel, 'Shop');
		const heard: string[] = [];
		kernel.appPort(instance).onBusEvent((hint) => heard.push(hint.cursor), {
			workspace: 'personal',
			project: shop,
		});
		const keep = async () => {
			must(await kernel.call(`${instance}-keep`, { text: 'x' }));
			await kernel.call('shell-info-get');
			await settled();
		};
		await keep();
		const before = heard.length;
		expect(before).toBeGreaterThan(0);
		const own = await kernel.appPort(instance).call<{ cursor: string }>('event-list', {});
		expect(heard.at(-1)).toBe(own.data?.cursor);
		await enter(kernel, 'Studio');
		const between = heard.length;
		await keep();
		await leave(kernel);
		await keep();
		expect(heard.length).toBe(between);
	});
});

describe('D266: each way an app calls from a project', () => {
	it('is refused level: workspace, and its store is the project’s', async () => {
		const { kernel } = await seed();
		const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, false, false);
		await publish(kernel, artifact, revision);
		must(await kernel.call(`${instance}-keep`, { text: 'outside' }));
		const port = kernel.appPort(instance);
		expect(await port.store?.get('note')).toBe('outside');
		const shop = await enter(kernel, 'Shop');
		expect(await port.store?.get('note')).toBeUndefined();
		await port.store?.put('note', 'shop');
		expect((await kept(kernel, instance)).note).toBe('shop');
		const surface = port.surface({ scope: { workspace: 'personal', project: shop } });
		const wide = { level: 'workspace' as const };
		expect([
			code(await port.call('kept', {}, wide)),
			code(await surface.call('kept', {}, wide)),
			code((await surface.worker?.call('kept', {}, wide)) as CommandResult),
		]).toEqual(['SCOPE_NOT_GRANTED', 'SCOPE_NOT_GRANTED', 'SCOPE_NOT_GRANTED']);
		expect((await surface.worker?.call('kept', {}))?.data).toMatchObject({ note: 'shop' });
		await leave(kernel);
		expect(await port.store?.get('note')).toBe('outside');
	});
});
