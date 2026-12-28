/**
 * A command that moves the screen after a wait moves only its own person's (phase 3 specification, 4.4; #6171): the
 * store's read or write is held inside the command, another person signs in, and it is let go.
 */

import type { JournalEntry } from '@lushly-dev/afd-core';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MembershipV1 } from '../scope/access.js';
import {
	createScopedWorkspace,
	documentsDeployment,
	documentsPorts,
	kitDeployment,
	kitPorts,
	replayKernel,
	type ScopedWorkspace,
} from '../testing.js';
import type { KernelEvent, LoamKernel } from '../types.js';

/** The chunk of what a connected app keeps (D263): `reached` once a command waits for it, and in once `go` settles. */
const chunk = vi.hoisted(() => ({
	reached: Promise.withResolvers<void>(),
	go: Promise.withResolvers<void>(),
}));
vi.mock('../late/connected-parts.js', async (original) => {
	chunk.reached.resolve();
	await chunk.go.promise;
	return original();
});

const BEA = 'mock-user-bea@example.com';
const OLU = 'mock-user-olu@example.com';
const PROVIDER: IdentityV1 = {
	mode: 'provider',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey', 'password'],
};
const ACME: MembershipV1 = {
	mode: 'provider',
	members: new Map([
		[BEA, 'member'],
		[OLU, 'owner'],
	]),
	digest: 'd1',
};

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

/** A store whose next read or write of one record waits until it is let go. */
class HeldStore extends MemoryAdapter {
	#held: { at: string; reached: () => void; go: Promise<void> } | undefined;

	/** Hold the next `table`/`id` access: `reached` resolves once a command waits on it. */
	hold(table: string, id: string) {
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		this.#held = { at: `${table}/${id}`, reached: reached.resolve, go: gate.promise };
		return { reached: reached.promise, go: gate.resolve };
	}

	/** Each record read or written since `watch`. */
	touched: string[] = [];

	async #wait(at: string): Promise<void> {
		this.touched.push(at);
		const held = this.#held;
		if (held?.at !== at) return;
		this.#held = undefined;
		held.reached();
		await held.go;
	}

	override async get<T>(table: string, id: string): Promise<T | null> {
		await this.#wait(`${table}/${id}`);
		return super.get<T>(table, id);
	}

	override async batchTyped(...args: Parameters<MemoryAdapter['batchTyped']>) {
		for (const operation of args[0])
			if ('id' in operation) await this.#wait(`${operation.table}/${operation.id}`);
		return super.batchTyped(...args);
	}
}

interface Held extends ScopedWorkspace {
	held: HeldStore;
	events: KernelEvent[];
}

/** Bea signed in, with her restricted project Vault, and the workspace active. */
async function bea(
	identity: 'provider' | 'local' = 'provider',
	held = new HeldStore()
): Promise<Held> {
	const made = await createScopedWorkspace({
		store: held,
		empty: true,
		deployment: documentsDeployment(),
		ports: documentsPorts(),
		...(identity === 'provider' ? { identity: PROVIDER, membership: ACME } : {}),
	});
	kernels.push(made.kernel);
	await signIn(made.kernel, 'bea@example.com');
	if ((await held.list('project')).data.length === 0) {
		const created = await made.kernel.call('project-create', {
			name: 'Vault',
			access: { mode: 'restricted', members: [BEA] },
		});
		expect(created.success, JSON.stringify(created.error)).toBe(true);
	}
	const events: KernelEvent[] = [];
	made.kernel.subscribe((event) => events.push(event));
	return Object.assign(made, { held, events });
}

const signIn = async (kernel: LoamKernel, email: string) => {
	const signed = await kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
	expect(signed.success, JSON.stringify(signed.error)).toBe(true);
};

/** A document of Bea's, in the workspace or in Vault. */
async function document(made: Held, project?: 'vault'): Promise<string> {
	if (project) expect((await made.kernel.call('scope-set', { project })).success).toBe(true);
	const created = await made.kernel.call<{ id: string }>('document-create', {
		type: 'probe',
		title: 'Plan',
	});
	expect(created.success, JSON.stringify(created.error)).toBe(true);
	if (project) expect((await made.kernel.call('scope-set', { project: null })).success).toBe(true);
	return created.data?.id as string;
}

/** A document that a connected app keeps, as its record says. */
async function connected(made: Held): Promise<string> {
	const plan = await document(made, 'vault');
	await made.held.update('document', plan, {
		instance: 'dual',
		source: { id: 'plan-1', updatedAt: null, goneAt: null },
	});
	return plan;
}

/** What main shows, and the scope it is in: all an address is made of. */
const screen = async ({ kernel }: Held) => ({
	scope: (await kernel.call<{ scope: unknown }>('scope-get')).data,
	main: (await kernel.call('section-get')).data,
	editor: (await kernel.call('editor-get')).data,
});

const journalOf = (made: Held) => made.journal.read() as Promise<JournalEntry[]>;
const replayed = async (made: Held, identity: 'provider' | 'local' = 'provider') =>
	(
		await replayKernel(await journalOf(made), {
			deployment: documentsDeployment(),
			ports: documentsPorts(),
			...(identity === 'provider' ? { identity: PROVIDER, membership: ACME } : {}),
		})
	).report;

/** The last event of `command`, which the address follows. */
const eventOf = (made: Held, command: string) =>
	made.events.filter((event) => event.command === command).at(-1);

describe('a command that waited moves no other person’s screen (#6171)', () => {
	it.each(['provider', 'local'] as const)(
		'document-open: Olu signs in during its read, and keeps their app, project and address, in %s mode',
		async (identity) => {
			const made = await bea(identity);
			const { kernel, held } = made;
			const plan = await document(made, 'vault');
			const read = held.hold('document', plan);
			const opening = kernel.call('document-open', { document: plan });
			await read.reached;
			await signIn(kernel, 'olu@example.com');
			expect((await kernel.call('app-open', { instance: 'dual' })).success).toBe(true);
			const before = await screen(made);
			read.go();
			const refused = await opening;
			expect(refused.error).toMatchObject({ code: 'SESSION_CHANGED', retryable: true });
			expect(refused.error?.suggestion).toBeTruthy();
			expect(await screen(made)).toEqual(before);
			expect(before.main).toMatchObject({ active: 'dual' });
			expect(eventOf(made, 'document-open')).toMatchObject({ success: false });
			expect(eventOf(made, 'document-open')).not.toHaveProperty('scopeChanged');
			expect(eventOf(made, 'document-open')).not.toHaveProperty('mainChanged');
			// It registered no record of Vault's editor either, which a replay would not hold.
			await kernel.call('view-state-list');
			expect((await replayed(made, identity)).diverged).toBe(false);
		}
	);

	it('document-open: a document in the scope main already shows closes no app of Olu’s', async () => {
		const made = await bea();
		const { kernel, held } = made;
		const plan = await document(made);
		const read = held.hold('document', plan);
		const opening = kernel.call('document-open', { document: plan });
		await read.reached;
		await signIn(kernel, 'olu@example.com');
		await kernel.call('app-open', { instance: 'dual' });
		const before = await screen(made);
		read.go();
		expect((await opening).error?.code).toBe('SESSION_CHANGED');
		expect(await screen(made)).toEqual(before);
	});

	it('document-open: another tab’s sign-in, not settled here yet, refuses it too', async () => {
		const made = await bea();
		const plan = await document(made, 'vault');
		const read = made.held.hold('document', plan);
		const opening = made.kernel.call('document-open', { document: plan });
		await read.reached;
		made.auth._setUser({ id: OLU, email: 'olu@example.com', name: 'olu' });
		read.go();
		expect((await opening).error?.code).toBe('SESSION_CHANGED');
		await vi.waitFor(() => expect(eventOf(made, 'session-settle')).toBeDefined());
		expect(eventOf(made, 'document-open')).not.toHaveProperty('scopeChanged');
		expect((await screen(made)).scope).toMatchObject({ scope: { workspace: 'personal' } });
	});

	it.each(['provider', 'local'] as const)(
		'document-open: Olu signs in while the editor’s tabs are read, and it has moved nothing by then, in %s mode',
		async (identity) => {
			const made = await bea(identity);
			const { kernel, held } = made;
			const first = await document(made, 'vault');
			const plan = await document(made, 'vault');
			await kernel.call('scope-set', { project: 'vault' });
			expect((await kernel.call('document-open', { document: first })).success).toBe(true);
			await kernel.call('scope-set', { project: null });
			// The tab's document, which the editor reads again before it opens another beside it.
			const read = held.hold('document', first);
			const opening = kernel.call('document-open', { document: plan });
			await read.reached;
			await signIn(kernel, 'olu@example.com');
			await kernel.call('app-open', { instance: 'dual' });
			const before = await screen(made);
			read.go();
			expect((await opening).error?.code).toBe('SESSION_CHANGED');
			expect(await screen(made)).toEqual(before);
			expect(eventOf(made, 'document-open')).not.toHaveProperty('scopeChanged');
			await signIn(kernel, 'bea@example.com');
			await kernel.call('section-open', { section: 'projects' });
			await kernel.call('scope-set', { project: 'vault' });
			expect((await replayed(made, identity)).diverged).toBe(false);
		}
	);

	it('document-open: an app whose person went on to another app and project while it read pulls them back to neither', async () => {
		const held = new HeldStore();
		const made = await createScopedWorkspace({
			store: held,
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		const { kernel } = made;
		kernels.push(kernel);
		const here = Object.assign(made, { held, events: [] });
		await kernel.call('scope-set', { project: null });
		const first = await document(here);
		const plan = await document(here);
		await kernel.call('document-open', { document: first });
		expect((await kernel.call('app-open', { instance: 'probe' })).success).toBe(true);
		const read = held.hold('document', first);
		const opening = kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('document-open', { document: plan });
		await read.reached;
		expect((await kernel.call('scope-set', { project: 'atlas' })).success).toBe(true);
		expect((await kernel.call('app-open', { instance: 'dual' })).success).toBe(true);
		const before = await screen(here);
		read.go();
		expect((await opening).error?.code).toBe('DOCUMENT_OPEN_NOT_ACTIVE');
		expect(await screen(here)).toEqual(before);
	});

	it('document-open: a connected app’s document, read while Olu signs in, opens no tab over their app', async () => {
		const made = await bea();
		const { kernel, held } = made;
		const plan = await connected(made);
		const read = held.hold('document', plan);
		const opening = kernel.call('document-open', { document: plan });
		await read.reached;
		await signIn(kernel, 'olu@example.com');
		expect((await kernel.call('app-open', { instance: 'probe' })).success).toBe(true);
		const before = await screen(made);
		read.go();
		expect((await opening).error?.code).toBe('SESSION_CHANGED');
		expect(await screen(made)).toEqual(before);
		expect(before.main).toMatchObject({ active: 'probe' });
		expect(eventOf(made, 'document-open')).not.toHaveProperty('mainChanged');
		// Bea's own opens it.
		await signIn(kernel, 'bea@example.com');
		expect((await kernel.call('document-open', { document: plan })).data).toMatchObject({
			tab: expect.any(String),
		});
	});

	it('the tab of a connected app’s document, whose chunk loads while Olu signs in, asks nothing in Olu’s name', async () => {
		const made = await bea();
		const { kernel } = made;
		const plan = await connected(made);
		const looking = kernel.documentPage?.(plan);
		await chunk.reached.promise;
		await signIn(kernel, 'olu@example.com');
		chunk.go.resolve();
		expect(await looking).toMatchObject({
			state: 'failed',
			title: '',
			error: { message: 'Who is signed in changed before the document opened' },
		});
		// Bea's own look is answered.
		await signIn(kernel, 'bea@example.com');
		expect(await kernel.documentPage?.(plan)).toMatchObject({ title: 'Plan' });
	});

	it('editor-close: held on its tabs, it closes no tab of Olu’s with the same id, nor drops its draft', async () => {
		const made = await bea();
		const { kernel, held } = made;
		const mine = await document(made);
		const theirs = await document(made);
		const opened = await kernel.call<{ tab: string }>('document-open', { document: mine });
		const tab = opened.data?.tab as string;
		const read = held.hold('document', mine);
		const closing = kernel.call('editor-close', { tab, discard: true });
		await read.reached;
		await signIn(kernel, 'olu@example.com');
		const other = await kernel.call<{ tab: string }>('document-open', { document: theirs });
		expect(other.data?.tab).toBe(tab);
		expect((await kernel.call('editor-dirty-set', { tab, dirty: true })).success).toBe(true);
		const before = await screen(made);
		read.go();
		expect((await closing).error?.code).toBe('SESSION_CHANGED');
		expect(await screen(made)).toEqual(before);
		expect(JSON.stringify(before.editor)).toContain('"dirty":true');
	});

	it('document-trash: a document read while Olu signs in closes no tab of theirs, and stays', async () => {
		const made = await bea();
		const { kernel, held } = made;
		const plan = await document(made);
		await kernel.call('document-open', { document: plan });
		const read = held.hold('document', plan);
		const trashing = kernel.call('document-trash', { document: plan });
		await read.reached;
		await signIn(kernel, 'olu@example.com');
		expect((await kernel.call('document-open', { document: plan })).success).toBe(true);
		const before = await screen(made);
		read.go();
		expect((await trashing).error?.code).toBe('SESSION_CHANGED');
		expect(await screen(made)).toEqual(before);
		expect(JSON.stringify(before.editor)).toContain(plan);
		expect(await held.get('document', plan)).toMatchObject({ status: 'active' });
		expect((await replayed(made)).entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});

	it('document-move: a document read while Olu signs in closes no tab of theirs, and stays', async () => {
		const made = await bea();
		const { kernel, held } = made;
		const garden = await kernel.call<{ id: string }>('project-create', { name: 'Garden' });
		const plan = await document(made);
		await kernel.call('document-open', { document: plan });
		const read = held.hold('document', plan);
		const moving = kernel.call('document-move', { document: plan, project: garden.data?.id });
		await read.reached;
		await signIn(kernel, 'olu@example.com');
		expect((await kernel.call('document-open', { document: plan })).success).toBe(true);
		const before = await screen(made);
		read.go();
		expect((await moving).error?.code).toBe('SESSION_CHANGED');
		expect(await screen(made)).toEqual(before);
		expect(JSON.stringify(before.editor)).toContain(plan);
		expect(await held.get<{ scope: object }>('document', plan)).toMatchObject({
			status: 'active',
			scope: { workspace: expect.any(String) },
		});
		expect((await held.get<{ scope: object }>('document', plan))?.scope).not.toHaveProperty(
			'project'
		);
		expect((await replayed(made)).entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});

	it.each(['document-trash', 'document-move'] as const)(
		'%s: the tabs of a project not opened yet are neither read nor tidied for Olu',
		async (name) => {
			const before = await bea('local');
			const garden = await before.kernel.call<{ id: string }>('project-create', { name: 'Garden' });
			const plan = await document(before, 'vault');
			const old = await document(before, 'vault');
			await before.kernel.call('document-open', { document: old });
			await before.kernel.flush();
			await before.kernel.dispose();
			// A tab of one that has gone since is tidied away once the project's tabs are read.
			await before.held.update('document', old, { status: 'trashed' });
			const made = await bea('local', before.held);
			const { kernel, held } = made;
			const read = held.hold('document', plan);
			const changing = kernel.call(name, {
				document: plan,
				...(name === 'document-move' ? { project: garden.data?.id } : {}),
			});
			await read.reached;
			await signIn(kernel, 'olu@example.com');
			held.touched = [];
			read.go();
			expect((await changing).error?.code).toBe('SESSION_CHANGED');
			// Whether the project is still open is read, and nothing of its tabs.
			expect(held.touched.filter((at) => !at.startsWith('project/'))).toEqual([]);
			expect(await held.get('document', plan)).toMatchObject({ status: 'active' });
		}
	);

	it('shell-open: a person’s own inbox row, read while Olu signs in, opens no section for them', async () => {
		const made = await bea();
		const { kernel, held } = made;
		await kernel.agent.call('project-create', { name: 'Asked' });
		const id = (await held.list<{ id: string }>('notification')).data[0]?.id as string;
		const read = held.hold('notification', id);
		const target = {
			kind: 'section',
			section: 'inbox',
			path: id,
			scope: { workspace: 'personal' },
		};
		const opening = kernel.call('shell-open', { target });
		await read.reached;
		await signIn(kernel, 'olu@example.com');
		await kernel.call('app-open', { instance: 'dual' });
		const before = await screen(made);
		read.go();
		expect((await opening).error?.code).toBe('SESSION_CHANGED');
		expect(await screen(made)).toEqual(before);
	});

	it('project-archive: queued behind a held write, it leaves Olu in the project they entered meanwhile', async () => {
		const made = await bea();
		const { kernel, held } = made;
		const atlas = await kernel.call<{ id: string }>('project-create', { name: 'Atlas' });
		await kernel.call('scope-set', { project: 'atlas' });
		const write = held.hold('project', atlas.data?.id as string);
		const renaming = kernel.call('project-update', { project: 'atlas', purpose: 'Maps' });
		await write.reached;
		const archiving = kernel.call('project-archive', { project: 'atlas' });
		await new Promise((resolve) => setTimeout(resolve, 0));
		await signIn(kernel, 'olu@example.com');
		expect((await kernel.call('scope-set', { project: 'atlas' })).success).toBe(true);
		const before = await screen(made);
		write.go();
		await renaming;
		expect((await archiving).error?.code).toBe('SESSION_CHANGED');
		const after = await screen(made);
		expect(after.main).toEqual(before.main);
		expect(after.scope).toMatchObject({
			scope: { project: atlas.data?.id },
			project: { status: 'active' },
		});
	});

	it('section-open: an agent’s inbox row, read while Olu signs in, opens no section for them', async () => {
		const made = await bea();
		const { kernel, held } = made;
		await kernel.agent.call('project-create', { name: 'Asked' });
		const row = (await held.list<{ id: string }>('notification')).data[0];
		expect(row).toBeDefined();
		const read = held.hold('notification', row?.id as string);
		const opening = kernel.agent.call('section-open', { section: 'inbox', path: row?.id });
		await read.reached;
		await signIn(kernel, 'olu@example.com');
		await kernel.call('app-open', { instance: 'dual' });
		const before = await screen(made);
		read.go();
		expect((await opening).error?.code).toBe('SESSION_CHANGED');
		expect(await screen(made)).toEqual(before);
	});

	it('document-open: signed out during its read, it moves nothing', async () => {
		const made = await bea();
		const plan = await document(made, 'vault');
		const read = made.held.hold('document', plan);
		const opening = made.kernel.call('document-open', { document: plan });
		await read.reached;
		await made.kernel.call('auth-sign-out');
		read.go();
		expect((await opening).error?.code).toBe('SESSION_CHANGED');
		expect(eventOf(made, 'document-open')).not.toHaveProperty('scopeChanged');
	});
});

describe('an app that owns the open tab moves nothing after the person moves on (#6222)', () => {
	async function ownedTab() {
		const held = new HeldStore();
		const made = await createScopedWorkspace({
			store: held,
			deployment: kitDeployment(),
			ports: kitPorts(),
		});
		kernels.push(made.kernel);
		const events: KernelEvent[] = [];
		made.kernel.subscribe((event) => events.push(event));
		const here: Held = Object.assign(made, { held, events });
		await made.kernel.call('scope-set', { project: null });
		const first = await document(here);
		const plan = await document(here);
		const opened = await made.kernel.call<{ tab: string }>('document-open', { document: first });
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		// Warm `ensure`'s trusted set so the hold below catches `owner()`'s read, not `ensure()`.
		expect((await made.kernel.call('editor-get')).success).toBe(true);
		return { here, first, plan, firstTab: opened.data?.tab as string };
	}

	const replayKit = async (here: Held) =>
		(
			await replayKernel(await journalOf(here), {
				deployment: kitDeployment(),
				ports: kitPorts(),
			})
		).report;

	it('change project during ownership read: refuses and leaves the person in the new project', async () => {
		const { here, first, plan } = await ownedTab();
		const { kernel, held } = here;
		const read = held.hold('document', first);
		const opening = kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('document-open', { document: plan });
		await read.reached;
		expect((await kernel.call('scope-set', { project: 'atlas' })).success).toBe(true);
		const before = await screen(here);
		const workspaceTabsBefore = (
			await kernel.call('editor-get', {}, { scope: { workspace: 'personal' } })
		).data;
		read.go();
		const refused = await opening;
		expect(refused.error?.code).toBe('DOCUMENT_OPEN_NOT_ACTIVE');
		expect(refused.error?.suggestion).toBeTruthy();
		expect(await screen(here)).toEqual(before);
		expect(
			(await kernel.call('editor-get', {}, { scope: { workspace: 'personal' } })).data
		).toEqual(workspaceTabsBefore);
		expect(eventOf(here, 'document-open')).toMatchObject({ success: false });
		expect(eventOf(here, 'document-open')).not.toHaveProperty('scopeChanged');
		expect(eventOf(here, 'document-open')).not.toHaveProperty('mainChanged');
		expect((await replayKit(here)).diverged).toBe(false);
	});

	it('switch app during ownership read: refuses and keeps the new app open', async () => {
		const { here, first, plan } = await ownedTab();
		const { kernel, held } = here;
		const read = held.hold('document', first);
		const opening = kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('document-open', { document: plan });
		await read.reached;
		expect((await kernel.call('app-open', { instance: 'dual' })).success).toBe(true);
		const before = await screen(here);
		read.go();
		const refused = await opening;
		expect(refused.error?.code).toBe('DOCUMENT_OPEN_NOT_ACTIVE');
		expect(refused.error?.suggestion).toBeTruthy();
		expect(await screen(here)).toEqual(before);
		expect(before.main).toMatchObject({ active: 'dual' });
		expect(eventOf(here, 'document-open')).toMatchObject({ success: false });
		expect(eventOf(here, 'document-open')).not.toHaveProperty('mainChanged');
		// A non-raced refusal (another app already active) is not marked page-decided.
		const direct = await kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('document-open', { document: plan });
		expect(direct.error?.code).toBe('DOCUMENT_OPEN_NOT_ACTIVE');
		expect(direct.error?.details).toBeUndefined();
		expect((await replayKit(here)).diverged).toBe(false);
	});

	it('activate another app’s tab during ownership read: refuses and stays on that tab', async () => {
		const { here, first, plan, firstTab } = await ownedTab();
		const { kernel, held } = here;
		const other = await kernel.call<{ id: string }>('document-create', {
			type: 'kitprobe-notes',
			title: 'Other',
		});
		expect(other.success, JSON.stringify(other.error)).toBe(true);
		const otherOpened = await kernel.call<{ tab: string }>('document-open', {
			document: other.data?.id as string,
		});
		expect(otherOpened.success, JSON.stringify(otherOpened.error)).toBe(true);
		const otherTab = otherOpened.data?.tab as string;
		expect((await kernel.call('editor-activate', { tab: firstTab })).success).toBe(true);
		const read = held.hold('document', first);
		const opening = kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('document-open', { document: plan });
		await read.reached;
		expect((await kernel.call('editor-activate', { tab: otherTab })).success).toBe(true);
		const before = await screen(here);
		read.go();
		const refused = await opening;
		expect(refused.error?.code).toBe('DOCUMENT_OPEN_NOT_ACTIVE');
		expect(refused.error?.suggestion).toBeTruthy();
		expect(await screen(here)).toEqual(before);
		expect(before.main).toMatchObject({ section: 'documents', path: other.data?.id });
		expect(eventOf(here, 'document-open')).toMatchObject({ success: false });
		expect(eventOf(here, 'document-open')).not.toHaveProperty('mainChanged');
		// A non-raced refusal (another app's tab already active) is not marked page-decided.
		const direct = await kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('document-open', { document: plan });
		expect(direct.error?.code).toBe('DOCUMENT_OPEN_NOT_ACTIVE');
		expect(direct.error?.details).toBeUndefined();
		expect((await replayKit(here)).diverged).toBe(false);
	});

	it.each(['same-app-tab', 'same-app-open'] as const)(
		'move to another surface of the same app (%s) during ownership read: refuses and replays as it ran',
		async (move) => {
			const { here, first, plan, firstTab } = await ownedTab();
			const { kernel, held } = here;
			let secondTab = '';
			if (move === 'same-app-tab') {
				const second = await document(here);
				const opened = await kernel.call<{ tab: string }>('document-open', { document: second });
				expect(opened.success, JSON.stringify(opened.error)).toBe(true);
				secondTab = opened.data?.tab as string;
				expect((await kernel.call('editor-activate', { tab: firstTab })).success).toBe(true);
			}
			const read = held.hold('document', first);
			const opening = kernel
				.appPort('probe')
				.surface({ scope: { workspace: 'personal' } })
				.call('document-open', { document: plan });
			await read.reached;
			if (move === 'same-app-tab') {
				expect((await kernel.call('editor-activate', { tab: secondTab })).success).toBe(true);
			} else {
				expect((await kernel.call('app-open', { instance: 'probe' })).success).toBe(true);
			}
			const before = await screen(here);
			read.go();
			const refused = await opening;
			expect(refused.error?.code).toBe('DOCUMENT_OPEN_NOT_ACTIVE');
			expect(await screen(here)).toEqual(before);
			expect((await replayKit(here)).diverged).toBe(false);
		}
	);

	it('modal-open during a same-app tab switch still succeeds and replays cleanly', async () => {
		const { here, first, firstTab } = await ownedTab();
		const { kernel, held } = here;
		const second = await document(here);
		const secondOpened = await kernel.call<{ tab: string }>('document-open', { document: second });
		expect(secondOpened.success, JSON.stringify(secondOpened.error)).toBe(true);
		const secondTab = secondOpened.data?.tab as string;
		expect((await kernel.call('editor-activate', { tab: firstTab })).success).toBe(true);
		const read = held.hold('document', first);
		const opening = kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('modal-open', { title: 'Sure?', body: 'Really.' });
		await read.reached;
		expect((await kernel.call('editor-activate', { tab: secondTab })).success).toBe(true);
		read.go();
		const opened = await opening;
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		expect((await replayKit(here)).diverged).toBe(false);
	});

	it('nothing changes during ownership read: still opens the document and replays', async () => {
		const { here, first, plan } = await ownedTab();
		const { kernel, held } = here;
		const read = held.hold('document', first);
		const opening = kernel
			.appPort('probe')
			.surface({ scope: { workspace: 'personal' } })
			.call('document-open', { document: plan });
		await read.reached;
		read.go();
		const opened = await opening;
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		expect((await screen(here)).main).toMatchObject({ section: 'documents', path: plan });
		expect((await replayKit(here)).diverged).toBe(false);
	});
});
