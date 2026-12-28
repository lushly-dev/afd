/**
 * #5933: a call's own checks (its app is on, its project is open to the person and not archived) run as it starts. What
 * changes that state while the call runs is journaled first, so the entry of the call says which checks let it through,
 * and a replay believes it.
 */

import { type CommandResult, type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import {
	type AppCallContextV1,
	defineApp,
	failure,
	type ManifestV3,
	success,
} from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScopedWorkspace, SOMEONE_ELSE, scopedPackages } from '../scope/fixtures.js';
import { createFixturePorts, replayKernel } from '../testing.js';
import {
	KIT_PROBE_DEFINITION,
	kitProbeManifest,
	PROBE_DOCUMENTS_DEFINITION,
	PROBE_DOCUMENTS_MANIFEST,
} from '../testing-documents.js';
import type { LoamKernel } from '../types.js';
import { NATIVE_HANDLER_TIMEOUT_MS } from './native.js';

const kernels: LoamKernel[] = [];
/** By key, a handler call held open: `began` once it runs, and it goes on once `end` is called. */
const holds = new Map<string, { began: () => void; ended: Promise<void> }>();
afterEach(async () => {
	vi.useRealTimers();
	holds.clear();
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

/** Hold the next call of `key`. A replay's finds no hold, so it never waits. */
function hold(key: string): { began: Promise<void>; end: () => void } {
	let began!: () => void;
	let end!: () => void;
	const started = new Promise<void>((resolve) => {
		began = resolve;
	});
	const ended = new Promise<void>((resolve) => {
		end = resolve;
	});
	holds.set(key, { began, ended });
	return { began: started, end };
}

const KEYED = {
	type: 'object',
	properties: { key: { type: 'string', minLength: 1 } },
	required: ['key'],
	additionalProperties: false,
};
const DESK_MANIFEST = {
	manifest_version: 4,
	protocol: 1,
	plugin: {
		id: 'desk',
		title: 'Desk',
		version: '1.0.0',
		description: 'A fixture whose calls a test holds open.',
		kind: 'native',
		domains: ['desk'],
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace', 'project'] },
	grants: [
		{ name: 'store', reason: 'Keeps its records.' },
		{ name: 'calls', reason: 'Makes and renames notes.' },
	],
	calls: [{ app: 'probe', documents: [{ type: 'probe', actions: ['create', 'rename', 'move'] }] }],
	commands: [
		['desk-put', 'store-write'],
		['desk-ask', 'store-write'],
		['desk-fail', 'store-write'],
		['desk-throw', 'store-write'],
		['desk-both', 'store-write'],
		['desk-many', 'store-write'],
		['desk-read', 'inspect'],
		['desk-peek', 'inspect'],
	].map(([name, effect]) => ({
		name,
		...(/ask|peek/.test(name as string) ? { confirm_prompt: 'Is this the right desk?' } : {}),
		title: name,
		description: `The fixture's ${name}.`,
		effects: [effect],
		input_schema: KEYED,
		...(/put|ask/.test(name as string) ? { expose: { apps: true } } : {}),
	})),
	ui: {
		surfaces: { main: { element: 'desk-main' } },
		settings: [
			{
				id: 'general',
				title: 'General',
				levels: ['workspace', 'project'],
				schema: {
					type: 'object',
					properties: { tidy: { type: 'boolean', title: 'Tidy', default: false } },
					additionalProperties: false,
				},
			},
		],
	},
} as unknown as ManifestV3;

async function held(key: string): Promise<void> {
	const found = holds.get(key);
	holds.delete(key);
	found?.began();
	await found?.ended;
}
const DESK = defineApp({
	sdk: 1,
	handlers: {
		'desk-put': (async ({ key }: { key: string }, context: AppCallContextV1) => {
			await held(key);
			await context.store?.put(key, true);
			return success({ key });
		}) as never,
		'desk-ask': (async ({ key }: { key: string }, context: AppCallContextV1) => {
			await held(key);
			await context.store?.put(key, true);
			return success({ key });
		}) as never,
		'desk-fail': (async ({ key }: { key: string }) => {
			await held(key);
			return failure({ code: 'DESK_FULL', message: 'The desk is full', suggestion: 'Clear it' });
		}) as never,
		'desk-throw': (async ({ key }: { key: string }) => {
			await held(key);
			throw new Error('The desk broke');
		}) as never,
		'desk-both': (async ({ key }: { key: string }, context: AppCallContextV1) => {
			const first = await context.client.call('desk-read', { key: 'first' });
			await held(key);
			const second = await context.client.call('desk-put', { key: 'second' });
			return success({ first: first.success, second: second.success });
		}) as never,
		'desk-many': (async ({ key }: { key: string }, context: AppCallContextV1) => {
			for (let index = 0; index < 400; index++)
				await context.client.call('desk-read', { key: `${index}` });
			await held(key);
			return success({ key });
		}) as never,
		'desk-peek': (async ({ key }: { key: string }) => {
			await held(key);
			return success({ key });
		}) as never,
		'desk-read': (async ({ key }: { key: string }, context: AppCallContextV1) => {
			await held(key);
			return success({ value: (await context.store?.get(key)) ?? null });
		}) as never,
	},
});

/** An app that may put something on the desk. */
const CLERK_MANIFEST = {
	...DESK_MANIFEST,
	plugin: { ...DESK_MANIFEST.plugin, id: 'clerk', title: 'Clerk', domains: ['clerk'] },
	grants: [{ name: 'calls', reason: 'Fills the desk.' }],
	calls: [{ app: 'desk', commands: ['desk-put', 'desk-ask'] }],
	commands: [
		{ name: 'clerk-read', description: 'Reads.', effects: ['inspect'], input_schema: KEYED },
	],
	ui: { surfaces: { main: { element: 'clerk-main' } } },
} as unknown as ManifestV3;
const CLERK = defineApp({ sdk: 1, handlers: { 'clerk-read': async () => success({}) } });

/** The probe's notes, which another app may change too, plus a document menu entry. */
const PROBE_MANIFEST = {
	...PROBE_DOCUMENTS_MANIFEST,
	manifest_version: 6,
	commands: [
		...(PROBE_DOCUMENTS_MANIFEST.commands ?? []),
		{
			name: 'probe-tidy',
			title: 'Tidy note',
			description: 'Tidy a probe note.',
			effects: ['store-write'],
			input_schema: {
				type: 'object',
				properties: { document: { type: 'string' } },
				required: ['document'],
				additionalProperties: false,
			},
		},
	],
	ui: {
		...PROBE_DOCUMENTS_MANIFEST.ui,
		documents: PROBE_DOCUMENTS_MANIFEST.ui?.documents?.map((declared) =>
			declared.id === 'probe'
				? {
						...declared,
						expose: { apps: true },
						instance_commands: [...(declared.instance_commands ?? []), 'probe-tidy'],
					}
				: declared
		),
		menus: [{ place: 'document', command: 'probe-tidy', label: 'Tidy note' }],
	},
} as typeof PROBE_DOCUMENTS_MANIFEST;

const PROBE_DEFINITION = defineApp({
	sdk: 1,
	handlers: {
		...PROBE_DOCUMENTS_DEFINITION.handlers,
		'probe-tidy': (async ({ document }: { document: string }, context: AppCallContextV1) => {
			await held(document);
			await context.store?.put(`doc/${document}`, { text: 'Tidied' });
			return success({ tidied: true });
		}) as never,
	},
});

const deployment = () => ({
	deployment_version: 2 as const,
	generation: 'checks',
	workspace: { id: 'personal', name: 'Personal' },
	sandbox_origin: null,
	apps: ['tasks', 'dual', 'solo', 'desk', 'clerk', 'probe', 'kitprobe'].map((id) => ({
		instance: id,
		app: id,
		package: `fixtures/${id}/`,
	})),
});
const ports = () =>
	createFixturePorts({
		...scopedPackages(),
		'fixtures/desk/': { manifest: DESK_MANIFEST, definition: DESK },
		'fixtures/clerk/': { manifest: CLERK_MANIFEST, definition: CLERK },
		'fixtures/probe/': {
			manifest: PROBE_MANIFEST,
			definition: PROBE_DEFINITION,
		},
		'fixtures/kitprobe/': { manifest: kitProbeManifest(), definition: KIT_PROBE_DEFINITION },
	});

/** Long enough for every call that waits for nothing to be journaled. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 40));

async function boot(agentsAct = false) {
	const journal = new MemoryJournalSink();
	const store = new MemoryAdapter();
	const made = await createScopedWorkspace({
		store,
		journal,
		deployment: deployment(),
		ports: ports(),
		agentsAct,
	});
	kernels.push(made.kernel);
	const { kernel, scopes } = made;
	/** A change to Atlas or an app. A sign-in it needs moves no call that already runs. */
	const change = async (name: string, input: unknown) => {
		if (name !== 'project-update') return kernel.call(name, input);
		// Only a member of it may close a project, so another person closes this one.
		const signed = await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		const changed = signed.success ? await kernel.call(name, input) : signed;
		// Back to the person the running call is for, whom an answer to a question is checked against.
		await kernel.call('auth-sign-out');
		return changed;
	};
	const from = (await journal.read()).length;
	return {
		journal,
		store,
		kernel,
		scopes,
		change,
		/** What was journaled since the workspace was made, in order, and what a replay of the whole changed. */
		async replayed() {
			const entries = await journal.read();
			const { report } = await replayKernel(entries, { deployment: deployment(), ports: ports() });
			return {
				commands: entries
					.slice(from)
					.map((entry: JournalEntry) => entry.command)
					.filter((command) => !/^(auth|session)-/.test(command)),
				different: report.entries.filter(({ status }) => status !== 'same'),
				/** The entries that say which checks let them through, by command. */
				passed: entries.flatMap(({ command, context }) =>
					context?.passed === undefined ? [] : [[command, context.passed]]
				),
			};
		},
	};
}
type Booted = Awaited<ReturnType<typeof boot>>;

const STATUS = ({ scopes }: Booted) => `status:${scopes.atlas.project}`;
/** What a person can do to Atlas or the app, and the check of a call there that would then refuse it. */
const CHANGES = [
	['the project archived', 'project-archive', { project: 'atlas' }, STATUS],
	[
		'the app switched off',
		'workspace-app-set',
		{ instance: 'desk', enabled: false },
		() => 'app:desk',
	],
	[
		'the project closed to the person',
		'project-update',
		{ project: 'atlas', access: { mode: 'restricted', members: [SOMEONE_ELSE] } },
		({ scopes }: Booted) => `access:${scopes.atlas.project}`,
	],
] as const;

const good = <T>(result: CommandResult<T>): CommandResult<T> => {
	expect(result.success, JSON.stringify(result.error)).toBe(true);
	return result;
};

/** A probe note in Atlas, by its id. */
async function note({ kernel, scopes }: Booted, type = 'probe'): Promise<string> {
	const { data } = good(
		await kernel.call<{ id: string }>(
			'document-create',
			{ type, title: 'Note' },
			{ scope: scopes.atlas }
		)
	);
	return data?.id as string;
}

/** Runs `then` once, as the store is about to write to `table`, and holds that write until it is done. */
function beforeWrite(store: MemoryAdapter, table: string, then: () => Promise<void>): void {
	const batch = store.batchTyped.bind(store);
	let done = false;
	store.batchTyped = (async (ops: Parameters<MemoryAdapter['batchTyped']>[0]) => {
		if (!done && ops.some((op) => op.table === table)) {
			done = true;
			await then();
		}
		return batch(ops);
	}) as typeof store.batchTyped;
}

/**
 * A slow `layout-get` in Beacon, a project not shown yet: no entry says that its project let it in, so every later change to
 * a project stays out of the journal until `end`.
 */
async function slowLayout({ kernel, store, scopes }: Booted) {
	good(await kernel.call('scope-set', { project: 'atlas' }));
	good(await kernel.call('app-open', { instance: 'desk' }));
	const { began, end } = hold('layout');
	const get = store.get.bind(store);
	store.get = (async (table: string, id: string) => {
		if (table !== 'project' && id.includes(scopes.beacon.project as string)) await held('layout');
		return get(table, id);
	}) as typeof store.get;
	return { read: () => kernel.call('layout-get', {}, { scope: scopes.beacon }), began, end };
}

/** Confirms the question open in the shell's slot, as the person does. */
async function confirmSlot({ kernel }: Booted): Promise<void> {
	let overlayId: string | undefined;
	await vi.waitFor(async () => {
		const { data } = await kernel.call<{ overlays: Array<{ overlayId: string }> }>(
			'overlay-list',
			{}
		);
		overlayId = data?.overlays[0]?.overlayId;
		expect(overlayId).toBeDefined();
	});
	good(await kernel.call('overlay-dismiss', { overlayId, result: 'confirm' }));
}

/** Holds a call open while something changes, which answers at once, then lets it end. */
async function changedDuring(
	made: Booted,
	key: string,
	call: () => Promise<CommandResult>,
	name: string,
	input: unknown
): Promise<CommandResult> {
	const running = hold(key);
	const calling = call();
	await running.began;
	good(await made.change(name, input));
	running.end();
	return calling;
}

describe('#5933: a call let through by checks that would refuse it by the time it ends', () => {
	it.each(CHANGES)('replays a person’s write after %s', async (_what, name, input, passed) => {
		const made = await boot();
		const write = () => made.kernel.call('desk-put', { key: 'a' }, { scope: made.scopes.atlas });
		good(await changedDuring(made, 'a', write, name, input));
		expect(await made.replayed()).toEqual({
			commands: [name, 'desk-put'],
			different: [],
			passed: [['desk-put', [passed(made)]]],
		});
	});

	it.each(CHANGES)('replays an agent’s write after %s', async (_what, name, input, passed) => {
		const made = await boot(true);
		const write = () =>
			made.kernel.agent.call('desk-put', { key: 'a' }, { scope: made.scopes.atlas });
		good(await changedDuring(made, 'a', write, name, input));
		expect(await made.replayed()).toEqual({
			commands: [name, 'desk-put'],
			different: [],
			passed: [['desk-put', [passed(made)]]],
		});
	});

	it.each([
		...CHANGES,
		[
			'the calling app switched off',
			'workspace-app-set',
			{ instance: 'clerk', enabled: false },
			() => 'app:clerk',
		],
	] as const)('replays another app’s write after %s', async (_what, name, input, passed) => {
		const made = await boot();
		good(await made.kernel.call('scope-set', { project: 'atlas' }));
		good(await made.kernel.call('app-open', { instance: 'clerk' }));
		const write = () => made.kernel.appPort('clerk').call('desk-put', { key: 'a' });
		good(await changedDuring(made, 'a', write, name, input));
		const { different, passed: said } = await made.replayed();
		expect({ different, said }).toEqual({
			different: [],
			said: [['desk-put', [passed(made)]]],
		});
	});

	it.each(CHANGES)('replays a query after %s', async (_what, name, input, passed) => {
		const made = await boot();
		const read = () => made.kernel.call('desk-read', { key: 'a' }, { scope: made.scopes.atlas });
		good(await changedDuring(made, 'a', read, name, input));
		expect(await made.replayed()).toEqual({
			commands: [name, 'desk-read'],
			different: [],
			// An archived project's queries go on, so nothing would have refused this one.
			passed: name === 'project-archive' ? [] : [['desk-read', [passed(made)]]],
		});
	});

	it('replays one after all three', async () => {
		const made = await boot();
		const write = hold('a');
		const writing = made.kernel.call('desk-put', { key: 'a' }, { scope: made.scopes.atlas });
		await write.began;
		for (const [, name, input] of CHANGES.slice(0, 2)) good(await made.kernel.call(name, input));
		good(await made.kernel.call('project-restore', { project: 'atlas' }));
		good(await made.change(CHANGES[2][1], CHANGES[2][2]));
		write.end();
		good(await writing);
		const { different, passed } = await made.replayed();
		expect(different).toEqual([]);
		// Not the archive, which was undone while it ran.
		expect(passed).toEqual([['desk-put', ['app:desk', `access:${made.scopes.atlas.project}`]]]);
	});

	it('says nothing of a call that nothing turned against, or no longer does', async () => {
		const made = await boot();
		const { kernel, scopes } = made;
		good(await kernel.call('desk-put', { key: 'before' }, { scope: scopes.atlas }));
		const write = hold('a');
		const writing = kernel.call('desk-put', { key: 'a' }, { scope: scopes.atlas });
		await write.began;
		good(await kernel.call('project-archive', { project: 'beacon' }));
		good(await kernel.call('workspace-app-set', { instance: 'dual', enabled: false }));
		good(await kernel.call('project-archive', { project: 'atlas' }));
		good(await kernel.call('project-restore', { project: 'atlas' }));
		write.end();
		good(await writing);
		const { different, passed } = await made.replayed();
		expect({ different, passed }).toEqual({ different: [], passed: [] });
		for (const { contextDigest } of await made.journal.read())
			expect(JSON.stringify(contextDigest)).not.toContain('passed');
	});

	it('leaves what the page and the person do next as they are', async () => {
		const made = await boot();
		const { kernel, scopes } = made;
		good(await kernel.call('scope-set', { project: 'atlas' }));
		const write = hold('a');
		const writing = kernel.call('desk-put', { key: 'a' }, { scope: scopes.atlas });
		await write.began;
		good(await kernel.call('project-archive', { project: 'atlas' }));
		good(await kernel.call('project-list', {}));
		good(await kernel.call('scope-set', { project: 'beacon' }));
		good(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
		good(await kernel.call('workspace-app-list', {}));
		good(await kernel.call('workspace-app-set', { instance: 'desk', order: 9 }));
		expect((await kernel.call('app-open', { instance: 'desk' })).error?.code).toBe('APP_DISABLED');
		const next = await kernel.call('desk-put', { key: 'b' }, { scope: scopes.beacon });
		expect(next.error?.code).toBe('APP_DISABLED');
		write.end();
		good(await writing);
		expect((await made.replayed()).different).toEqual([]);
	});
});

describe('#5933: a change undone, whose entry waits for a read that began before it', () => {
	/** As the other person, who alone may close Atlas or open it again. */
	const asSomeone = async <T>({ kernel }: Booted, act: () => Promise<T>): Promise<T> => {
		good(
			await kernel.call('auth-sign-in', {
				method: 'credentials',
				email: 'someone@example.com',
				password: 'x',
			})
		);
		const done = await act();
		await kernel.call('auth-sign-out');
		return done;
	};
	const CLOSED = { mode: 'restricted', members: [SOMEONE_ELSE] };
	const UNDONE = [
		['archived', 'project-archive', {}, 'project-restore', {}, 'status'],
		[
			'closed to the person',
			'project-update',
			{ access: CLOSED },
			'project-update',
			{ access: { mode: 'workspace' } },
			'access',
		],
	] as const;

	it.each(
		UNDONE.flatMap((row) => [
			['begun before it was', ...row] as const,
			['begun once it was open again', ...row] as const,
		])
	)('replays a write %s %s', async (when, _what, away, gone, back, open, check) => {
		const made = await boot();
		const { kernel, scopes } = made;
		const write = hold('a');
		const put = () => kernel.call('desk-put', { key: 'a' }, { scope: scopes.atlas });
		let writing = when === 'begun before it was' ? put() : undefined;
		if (writing) await write.began;
		const layout = await slowLayout(made);
		const { reading, opening } = await asSomeone(made, async () => {
			good(await kernel.call(away, { project: 'atlas', ...gone }));
			const reading = layout.read();
			await layout.began;
			const opening = kernel.call(back, { project: 'atlas', ...open });
			// In effect, and not in the journal: its entry waits for the layout's.
			await settled();
			return { reading, opening };
		});
		writing ??= put();
		await write.began;
		write.end();
		good(await writing);
		expect((await made.journal.read()).at(-1)?.command).toBe('desk-put');
		layout.end();
		good(await reading);
		good(await opening);
		const { commands, different, passed } = await made.replayed();
		expect(different).toEqual([]);
		expect(commands.slice(2)).toEqual([away, 'desk-put', 'layout-get', back]);
		expect(passed).toEqual([['desk-put', [`${check}:${scopes.atlas.project}`]]]);
		// Once the change back is in the journal, a call says nothing more of it.
		good(await kernel.call('desk-put', { key: 'b' }, { scope: scopes.atlas }));
		expect((await made.replayed()).passed).toHaveLength(1);
	});
});

describe('#5933: a change the journal refused', () => {
	it('is kept no longer than its call, so a later write says nothing of it', async () => {
		const made = await boot();
		const { journal, kernel, scopes } = made;
		const append = journal.append.bind(journal);
		let refused = 0;
		journal.append = async (entry) => {
			if (entry.command === 'project-restore' && refused === 0) {
				refused++;
				throw new Error('The disk is full');
			}
			return append(entry);
		};
		for (const command of ['archive', 'restore', 'archive', 'restore'])
			good(await kernel.call(`project-${command}`, { project: 'atlas' }));
		expect(refused).toBe(1);
		good(await kernel.call('desk-put', { key: 'a' }, { scope: scopes.atlas }));
		const last = (await journal.read()).at(-1);
		expect(last?.command).toBe('desk-put');
		expect(last?.context).not.toHaveProperty('passed');
	});
});

describe('#5933: the settings’ own commands', () => {
	it.each(
		CHANGES.flatMap((row) => [
			['autonomy-set', 'autonomy', ...row] as const,
			['setting-set', 'setting', ...row] as const,
			['setting-reset', 'setting', ...row] as const,
		])
	)('replays %s, storing in %s, after %s', async (command, table, _what, name, input, check) => {
		const made = await boot();
		const { kernel, scopes } = made;
		const row = { level: 'project', project: scopes.atlas.project, instance: 'desk', mode: 'ask' };
		const set = { section: 'desk.general', key: 'tidy', value: true, level: 'project' };
		const { value: _value, ...reset } = set;
		const given = { 'autonomy-set': row, 'setting-set': set, 'setting-reset': reset }[command];
		if (command === 'setting-reset')
			good(await kernel.call('setting-set', set, { scope: scopes.atlas }));
		beforeWrite(made.store, table, async () => {
			good(await made.change(name, input));
		});
		good(await kernel.call(command, given, { scope: scopes.atlas }));
		const { commands, different, passed } = await made.replayed();
		expect(different).toEqual([]);
		expect(commands.slice(-2)).toEqual([name, command]);
		expect(passed).toEqual([[command, [check(made)]]]);
	});
});

describe('#5933: how such a call ends', () => {
	it.each([
		['fails', 'desk-fail', 'DESK_FULL'],
		['throws', 'desk-throw', 'HANDLER_THREW'],
	])('let through, then %s', async (_what, command, code) => {
		const made = await boot();
		const write = () => made.kernel.call(command, { key: 'a' }, { scope: made.scopes.atlas });
		const ended = await changedDuring(made, 'a', write, 'project-archive', { project: 'atlas' });
		expect(ended.error?.code).toBe(code);
		expect(await made.replayed()).toEqual({
			commands: ['project-archive', command],
			different: [],
			passed: [[command, [`status:${made.scopes.atlas.project}`]]],
		});
	});

	it('let through, then stopped at its deadline', async () => {
		const made = await boot();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const write = hold('a');
		const writing = made.kernel.call('desk-put', { key: 'a' }, { scope: made.scopes.atlas });
		await write.began;
		good(await made.kernel.call('project-archive', { project: 'atlas' }));
		await vi.advanceTimersByTimeAsync(NATIVE_HANDLER_TIMEOUT_MS + 1000);
		expect((await writing).error?.code).toBe('HANDLER_TIMEOUT');
		vi.useRealTimers();
		expect((await made.replayed()).different).toEqual([]);
	});

	it('refused as it started, which no mark turns into a success', async () => {
		const made = await boot();
		const { kernel, scopes } = made;
		good(await kernel.call('project-archive', { project: 'atlas' }));
		const refused = await kernel.call('desk-put', { key: 'a' }, { scope: scopes.atlas });
		expect(refused.error?.code).toBe('PROJECT_ARCHIVED');
		expect(await made.replayed()).toEqual({
			commands: ['project-archive', 'desk-put'],
			different: [],
			passed: [],
		});
	});

	it('takes a mark from no caller, and none a live kernel is given', async () => {
		const made = await boot(true);
		const { kernel, scopes } = made;
		good(await kernel.call('project-archive', { project: 'atlas' }));
		const passed = [`status:${scopes.atlas.project}`];
		const options = { scope: scopes.atlas, passed, _meta: { 'dev.loam/passed': passed } };
		for (const caller of [kernel, kernel.agent, kernel.appPort('desk')]) {
			const refused = await caller.call('desk-put', { key: 'a' }, options as never);
			expect(refused.success).toBe(false);
		}
		expect((await made.replayed()).passed).toEqual([]);
	});
});

describe('#5933: the calls such a call makes itself', () => {
	it.each(CHANGES)('answers them from their entries, made before and after %s', async (...row) => {
		const [, name, input] = row;
		const made = await boot();
		const write = () => made.kernel.call('desk-both', { key: 'a' }, { scope: made.scopes.atlas });
		const ended = good(await changedDuring(made, 'a', write, name, input));
		// The first went through and the second was refused, live and in the replay.
		expect(ended.data).toMatchObject({ first: true, second: false });
		expect((await made.replayed()).different).toEqual([]);
	});
});

describe('#5933: the documents’ own commands', () => {
	const during = async (
		made: Booted,
		table: string,
		change: () => Promise<CommandResult>,
		call: () => Promise<CommandResult>
	) => {
		let changed: Promise<CommandResult> | undefined;
		beforeWrite(made.store, table, async () => {
			changed = change();
			await changed;
		});
		const result = await call();
		good(await (changed as unknown as Promise<CommandResult>));
		return result;
	};

	it.each([
		['probe-content-set', 'app-probe', { text: 'Late' }],
		['document-rename', 'document', { title: 'Late' }],
		['document-create', 'document', { type: 'probe' }],
	])('replays %s when its project is archived while it writes', async (name, table, input) => {
		const made = await boot();
		const { kernel, scopes } = made;
		const document = await note(made);
		const given = name === 'document-create' ? input : { document, ...input };
		good(
			await during(
				made,
				table,
				() => kernel.call('project-archive', { project: 'atlas' }),
				() => kernel.call(name, given, { scope: scopes.atlas })
			)
		);
		expect(await made.replayed()).toEqual({
			commands: ['document-create', 'project-archive', name],
			different: [],
			passed: [[name, [`status:${scopes.atlas.project}`]]],
		});
	});

	it.each(CHANGES)('replays a document made in a project it names, after %s', async (...row) => {
		const [, name, input] = row;
		const made = await boot();
		const off = name === 'workspace-app-set' ? { instance: 'probe', enabled: false } : input;
		good(
			await during(
				made,
				'document',
				() => made.change(name, off),
				() => made.kernel.call('document-create', { type: 'probe', project: 'atlas' })
			)
		);
		const { different, passed } = await made.replayed();
		expect(different).toEqual([]);
		expect(passed.map(([command]) => command)).toEqual(['document-create']);
	});

	it.each(CHANGES)('replays a document’s move out of Atlas after %s', async (...row) => {
		const [, name, input] = row;
		const made = await boot();
		const { kernel, scopes } = made;
		const document = await note(made);
		const off = name === 'workspace-app-set' ? { instance: 'probe', enabled: false } : input;
		good(
			await during(
				made,
				'document',
				() => made.change(name, off),
				() => kernel.call('document-move', { document, project: 'beacon' }, { scope: scopes.atlas })
			)
		);
		expect((await made.replayed()).different).toEqual([]);
	});

	it.each([
		['the person’s', undefined],
		['its app’s own', 'kitprobe'],
	])(
		'replays %s save of a kit document whose app was switched off meanwhile',
		async (_whose, app) => {
			const made = await boot();
			const { kernel, scopes } = made;
			good(await kernel.call('scope-set', { project: 'atlas' }));
			const document = await note(made, 'kitprobe-notes');
			const caller = app === undefined ? kernel : kernel.appPort(app);
			const saved = await during(
				made,
				'document_content',
				() => kernel.call('workspace-app-set', { instance: 'kitprobe', enabled: false }),
				() =>
					caller.call(
						'document-content-set',
						{ document, expectedRevision: 0, content: 'Late' },
						app === undefined ? { scope: scopes.atlas } : undefined
					)
			);
			good(saved);
			const { different, passed } = await made.replayed();
			expect(different).toEqual([]);
			expect(passed).toEqual([['document-content-set', ['app:kitprobe']]]);
		}
	);

	it('takes back that an app was on when a later look of the same call finds it off', async () => {
		const made = await boot();
		const { kernel, store } = made;
		good(await kernel.call('scope-set', { project: 'atlas' }));
		const document = await note(made, 'kitprobe-notes');
		const get = store.get.bind(store);
		let reads = 0;
		// Its own save reads the document twice, and asks each time whether the app has its type.
		store.get = (async (table: string, id: string) => {
			if (table === 'document' && ++reads === 2)
				good(await kernel.call('workspace-app-set', { instance: 'kitprobe', enabled: false }));
			return get(table, id);
		}) as typeof store.get;
		const saved = await kernel
			.appPort('kitprobe')
			.call('document-content-set', { document, expectedRevision: 0, content: 'Late' });
		expect(saved.error?.code).toBe('DOCUMENT_NOT_FOUND');
		const { commands, different, passed } = await made.replayed();
		expect(commands.slice(-2)).toEqual(['workspace-app-set', 'document-content-set']);
		expect({ different, passed }).toEqual({ different: [], passed: [] });
	});

	it.each(
		CHANGES.flatMap((row) =>
			['document-create', 'document-import', 'document-move'].map(
				(command) => [command, ...row] as const
			)
		)
	)('replays an agent’s %s after %s', async (command, _what, name, input) => {
		const made = await boot(true);
		const { kernel, scopes } = made;
		const document = await note(made);
		const { data: envelope } = good(
			await kernel.call('document-export', { document }, { scope: scopes.atlas })
		);
		const given = {
			'document-create': { type: 'probe', project: 'atlas' },
			'document-import': { type: 'probe', project: 'atlas', envelope },
			'document-move': { document, project: 'beacon' },
		}[command];
		const off = name === 'workspace-app-set' ? { instance: 'probe', enabled: false } : input;
		good(
			await during(
				made,
				'document',
				() => made.change(name, off),
				() => kernel.agent.call(command, given, { scope: scopes.atlas })
			)
		);
		const { different, passed } = await made.replayed();
		expect(different).toEqual([]);
		expect(passed.map(([of]) => of)).toEqual([command]);
	});

	it.each(
		[
			...CHANGES,
			['the notes’ app switched off', 'workspace-app-set', { instance: 'probe', enabled: false }],
		].flatMap((row) =>
			['document-create', 'document-rename', 'document-move'].map(
				(command) => [command, ...row] as [string, string, string, unknown]
			)
		)
	)('replays another app’s %s after %s', async (command, _what, name, input) => {
		const made = await boot();
		const { kernel } = made;
		const document = await note(made);
		good(await kernel.call('scope-set', { project: 'atlas' }));
		good(await kernel.call('app-open', { instance: 'desk' }));
		const given = {
			'document-create': { type: 'probe', title: 'Late' },
			'document-rename': { document, title: 'Late' },
			'document-move': { document, project: null },
		}[command];
		good(
			await during(
				made,
				'document',
				() => made.change(name, input),
				() => kernel.appPort('desk').call(command, given)
			)
		);
		const { different, passed } = await made.replayed();
		expect(different).toEqual([]);
		expect(passed.map(([of]) => of)).toEqual([command]);
	});

	/** The app that calls, the notes' own app, or the project they are in. */
	const AROUND = [
		['the calling app switched off', 'workspace-app-set', { instance: 'desk', enabled: false }],
		['the notes’ app switched off', 'workspace-app-set', { instance: 'probe', enabled: false }],
		['the project archived', 'project-archive', { project: 'atlas' }],
		[
			'the project closed to the person',
			'project-update',
			{ project: 'atlas', access: { mode: 'restricted', members: [SOMEONE_ELSE] } },
		],
	] as const;
	const given = (command: string, document: string) =>
		({
			'document-create': { type: 'probe', title: 'Late' },
			'document-rename': { document, title: 'Late' },
			'document-move': { document, project: null },
		})[command];

	/** Starts `change` in the look numbered `read` that another app's `command` takes, and says when it has ended. */
	const changedInLook = (
		{ store }: Booted,
		command: string,
		read: number,
		change: () => Promise<CommandResult>
	) => {
		const looked = command === 'document-create' ? 'project' : 'document';
		const get = store.get.bind(store);
		let reads = 0;
		let changing: Promise<CommandResult> | undefined;
		store.get = (async (table: string, id: string) => {
			if (table === looked && ++reads === read) {
				changing = change();
				await settled();
			}
			return get(table, id);
		}) as typeof store.get;
		return async () => {
			store.get = get;
			expect(changing).toBeDefined();
			good(await (changing as Promise<CommandResult>));
		};
	};

	it.each(
		AROUND.flatMap((row) =>
			['document-create', 'document-rename', 'document-move'].flatMap((command) =>
				[1, 2].map((read) => [command, ...row, read] as const)
			)
		)
	)('replays a %s a person confirmed for an app off screen, with %s in a look', async (...row) => {
		const [command, , name, input, read] = row;
		const made = await boot();
		const { kernel } = made;
		const document = await note(made);
		good(await kernel.call('scope-set', { project: 'atlas' }));
		const asked = await kernel.appPort('desk').call(command, given(command, document));
		const details = asked.error?.details as { notification: string } | undefined;
		const act = { notification: details?.notification, answer: 'confirm' };
		const ended = changedInLook(made, command, read, () => made.change(name, input));
		await kernel.call('notification-act', act);
		await ended();
		expect((await made.replayed()).different).toEqual([]);
	});

	it.each(
		AROUND.flatMap((row) =>
			['document-create', 'document-rename', 'document-move'].map(
				(command) => [command, ...row] as const
			)
		)
	)('replays a %s a person confirmed for an app off screen, after %s', async (...row) => {
		const [command, , name, input] = row;
		const made = await boot();
		const { kernel } = made;
		const document = await note(made);
		good(await kernel.call('scope-set', { project: 'atlas' }));
		const asked = await kernel.appPort('desk').call(command, given(command, document));
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const details = asked.error?.details as { notification: string } | undefined;
		const act = { notification: details?.notification, answer: 'confirm' };
		const { data } = good(
			await during(
				made,
				'document',
				() => made.change(name, input),
				() => kernel.call('notification-act', act)
			)
		);
		expect(data).toMatchObject({ state: 'confirmed' });
		expect((await made.replayed()).different).toEqual([]);
	});

	it.each(
		AROUND.flatMap((row) =>
			(
				[
					['document-rename', 'is not there', 1],
					['document-rename', 'is there', 1],
					['document-rename', 'is looked at again', 2],
					['document-move', 'is not there', 1],
					['document-move', 'is there', 1],
					['document-move', 'is looked at again', 2],
					// Its look is at the project, as no note is there yet.
					['document-create', 'is new', 1],
					['document-create', 'is new and looked at again', 2],
				] as const
			).map(([command, which, read]) => [command, which, ...row, read] as const)
		)
	)('replays another app’s %s of a note that %s, with %s in its look', async (...row) => {
		const [command, which, , name, input, read] = row;
		const made = await boot();
		const { kernel } = made;
		const document = await note(made);
		good(await kernel.call('scope-set', { project: 'atlas' }));
		good(await kernel.call('app-open', { instance: 'desk' }));
		const ended = changedInLook(made, command, read, () => made.change(name, input));
		const id = which === 'is not there' ? 'doc_missing00000' : document;
		const answer = await kernel.appPort('desk').call(command, given(command, id));
		await ended();
		if (which === 'is not there') expect(answer.error?.code).toBe('DOCUMENT_NOT_FOUND');
		expect((await made.replayed()).different).toEqual([]);
	});

	it('replays a write that waited for its document, then found its project archived', async () => {
		const made = await boot();
		const { kernel, scopes } = made;
		const scope = scopes.atlas;
		const document = await note(made);
		let second: Promise<CommandResult> | undefined;
		good(
			await during(
				made,
				'app-probe',
				async () => {
					second = kernel.call('probe-content-set', { document, text: 'Second' }, { scope });
					await settled();
					return kernel.call('project-archive', { project: 'atlas' });
				},
				() => kernel.call('probe-content-set', { document, text: 'First' }, { scope })
			)
		);
		expect((await second)?.error?.code).toBe('PROJECT_ARCHIVED');
		const { different, passed } = await made.replayed();
		expect(different).toEqual([]);
		expect(passed).toEqual([['probe-content-set', [`status:${scope.project}`]]]);
	});

	it('replays a write refused for the trash that came first', async () => {
		const made = await boot();
		const { kernel, scopes } = made;
		const document = await note(made);
		good(await kernel.call('document-trash', { document }, { scope: scopes.atlas }));
		const late = { document, text: 'Late' };
		const refused = await kernel.call('probe-content-set', late, { scope: scopes.atlas });
		expect(refused.error?.code).toBe('DOCUMENT_TRASHED');
		expect((await made.replayed()).different).toEqual([]);
	});
});

describe('#5933: a call the person was asked about', () => {
	const input = { key: 'a' };

	it.each([
		...CHANGES,
		['the calling app switched off', 'workspace-app-set', { instance: 'clerk', enabled: false }],
	] as const)('replays another app’s write the person confirmed, after %s', async (...row) => {
		const [, name, change] = row;
		const made = await boot();
		good(await made.kernel.call('scope-set', { project: 'atlas' }));
		const asked = await made.kernel.appPort('clerk').call('desk-ask', input);
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const details = asked.error?.details as { notification: string } | undefined;
		const confirm = { notification: details?.notification, answer: 'confirm' };
		const act = () => made.kernel.call('notification-act', confirm);
		const { data } = good(await changedDuring(made, 'a', act, name, change));
		expect(data).toMatchObject({ state: 'confirmed' });
		expect((await made.replayed()).different).toEqual([]);
	});

	/** The question an agent's call raised. */
	const asked = async ({ kernel, scopes }: Booted) => {
		const pending = await kernel.agent.call('desk-put', input, { scope: scopes.atlas });
		expect(pending.error?.code).toBe('CONFIRMATION_PENDING');
		const details = pending.error?.details as { notification: string } | undefined;
		return details?.notification ?? '';
	};

	it.each(CHANGES)('replays an agent’s write the person allowed, after %s', async (...row) => {
		const [, name, change] = row;
		const made = await boot();
		const notification = await asked(made);
		const act = () => made.kernel.call('notification-act', { notification, answer: 'confirm' });
		const { data } = good(await changedDuring(made, 'a', act, name, change));
		expect(data).toMatchObject({ state: 'confirmed' });
		const { different, passed } = await made.replayed();
		expect(different).toEqual([]);
		expect(passed.map(([command]) => command)).toEqual(['desk-put', 'notification-act']);
	});

	it('replays a write refused since its project was archived before the answer', async () => {
		const made = await boot();
		const notification = await asked(made);
		good(await made.kernel.call('project-archive', { project: 'atlas' }));
		const { data } = good(
			await made.kernel.call('notification-act', { notification, answer: 'confirm' })
		);
		expect(data).toMatchObject({ state: 'declined', reason: 'access' });
		const { different, passed } = await made.replayed();
		expect({ different, passed }).toEqual({ different: [], passed: [] });
	});

	it.each(CHANGES)('replays a person’s own write they confirmed, after %s', async (...row) => {
		const [, name, change, check] = row;
		const made = await boot();
		const write = hold('a');
		const writing = made.kernel.call('desk-ask', input, { scope: made.scopes.atlas });
		await confirmSlot(made);
		await write.began;
		good(await made.change(name, change));
		write.end();
		good(await writing);
		const { different, passed } = await made.replayed();
		expect(different).toEqual([]);
		// The write's own check, and the one made again once they confirmed it.
		expect(passed).toEqual([['desk-ask', [check(made), `again/${check(made)}`]]]);
	});

	it.each(CHANGES.slice(0, 2))(
		'replays a person’s own write refused as they confirmed it, after %s',
		async (_what, name, change, check) => {
			const made = await boot();
			const writing = made.kernel.call('desk-ask', input, { scope: made.scopes.atlas });
			await vi.waitFor(async () => {
				const { data } = await made.kernel.call<{ overlays: unknown[] }>('overlay-list', {});
				expect(data?.overlays).toHaveLength(1);
			});
			good(await made.change(name, change));
			await confirmSlot(made);
			expect((await writing).error?.code).toBe('CONFIRMATION_DECLINED');
			const { different, passed } = await made.replayed();
			// What let it ask, not what refused it since.
			expect({ different, passed }).toEqual({
				different: [],
				passed: [['desk-ask', [check(made)]]],
			});
		}
	);

	it('says nothing of a project archived under a query they confirmed, which goes on there', async () => {
		const made = await boot();
		const read = hold('a');
		const reading = made.kernel.call('desk-peek', input, { scope: made.scopes.atlas });
		await confirmSlot(made);
		await read.began;
		good(await made.kernel.call('project-archive', { project: 'atlas' }));
		read.end();
		good(await reading);
		const { different, passed } = await made.replayed();
		expect({ different, passed }).toEqual({ different: [], passed: [] });
	});

	it('stops a replay at an answer whose checks are too many for its entry', async () => {
		const made = await boot();
		good(await made.kernel.call('scope-set', { project: 'atlas' }));
		const pushed = good(
			await made.kernel
				.appPort('desk')
				.call<{ notification: { id: string } }>('notification-push', {
					title: 'Tidy it',
					action: { command: 'desk-many', label: 'Tidy', input },
				})
		);
		const notification = pushed.data?.notification.id;
		const act = () => made.kernel.call('notification-act', { notification });
		const [, , name, change] = ['', ...CHANGES[1]] as const;
		good(await changedDuring(made, 'a', act, name, change));
		const entries = await made.journal.read();
		expect(entries.at(-1)).toMatchObject({ contextOmitted: ['passed'] });
		const cut = entries.find(({ contextOmitted }) => contextOmitted?.includes('passed'));
		await expect(made.replayed()).rejects.toMatchObject({
			code: 'REPLAY_ENTRY_TRUNCATED',
			message: expect.stringContaining('The journal omitted passed on seq'),
			details: { seq: cut?.seq },
		});
	});

	it.each(CHANGES)('replays a notice’s action after %s', async (...row) => {
		const [, name, change] = row;
		const made = await boot();
		// An app's own calls run in the scope on screen.
		good(await made.kernel.call('scope-set', { project: 'atlas' }));
		const pushed = good(
			await made.kernel
				.appPort('desk')
				.call<{ notification: { id: string } }>('notification-push', {
					title: 'Put it back',
					action: { command: 'desk-put', label: 'Put', input },
				})
		);
		const notification = pushed.data?.notification.id;
		const act = () => made.kernel.call('notification-act', { notification });
		const { data } = good(await changedDuring(made, 'a', act, name, change));
		expect(data).toMatchObject({ state: 'done' });
		expect((await made.replayed()).different).toEqual([]);
	});

	it.each(CHANGES)('replays a document menu entry (menu-run) after %s', async (...row) => {
		const [, name, change] = row;
		const made = await boot();
		const document = await note(made);
		const off = name === 'workspace-app-set' ? { instance: 'probe', enabled: false } : change;
		const run = () =>
			made.kernel.call(
				'menu-run',
				{ place: 'document', document, entry: 'probe:probe-tidy' },
				{ scope: made.scopes.atlas }
			);
		const { data } = good(await changedDuring(made, document, run, name, off));
		expect(data).toEqual({ command: 'probe-tidy', data: { tidied: true } });
		expect((await made.replayed()).different).toEqual([]);
	});
});
