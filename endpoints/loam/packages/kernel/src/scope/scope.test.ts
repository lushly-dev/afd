/**
 * Scope in the context, the journal and replay (phase 2 specification, 3.2, 3.4 and 10; E4's units),
 * and `decideAccess` (3.4).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { type BootProjectionV2, readBoot } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernel } from '../kernel.js';
import type { LayoutStateV0 } from '../layout.js';
import {
	createFixedEnvironment,
	createScopedWorkspace,
	createSteppingClock,
	diffJournals,
	replayKernel,
	type ScopedWorkspace,
	scopedDeployment,
	scopedPorts,
} from '../testing.js';
import type { AppSummary, KernelEvent, LoamKernel, ProjectV1, ScopeV1 } from '../types.js';
import { decideAccess, LOCAL_ACTOR, LOCAL_MEMBERSHIP, personKey } from './access.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const WORKSPACE: ScopeV1 = { workspace: 'personal' };
/** Atlas's scope, set by the test's workspace: its id comes off the journal's tape. */
let ATLAS: ScopeV1;
const PERSON = 'mock-user-person@example.com';

async function scoped(options: Parameters<typeof createScopedWorkspace>[0] = {}) {
	const workspace = await createScopedWorkspace(options);
	kernels.push(workspace.kernel);
	if (!options.empty) ATLAS = workspace.scopes.atlas;
	return workspace;
}

const entries = (workspace: ScopedWorkspace) => workspace.journal.read();

/**
 * A kernel clock the test sets, stepping a millisecond per reading, which the fixture's Mock shares: a session ends
 * on the kernel's time (phase 3 specification, 4.4; amended in its step 2 from faking the system's).
 */
function settableClock(start: number) {
	let at = start;
	return {
		now: () => at++,
		set(time: number) {
			at = time;
		},
	};
}
const lastEntry = async (workspace: ScopedWorkspace) =>
	(await entries(workspace)).at(-1) as JournalEntry;
const replayOf = (journal: readonly JournalEntry[]) =>
	replayKernel(journal, { deployment: scopedDeployment(), ports: scopedPorts() });

async function signIn(workspace: ScopedWorkspace) {
	return workspace.kernel.call('auth-sign-in', {
		method: 'credentials',
		email: 'person@example.com',
		password: 'x',
	});
}

/** A project restricted to the person, created while they are signed in, and entered. */
async function enterRestricted(workspace: ScopedWorkspace): Promise<ProjectV1> {
	await signIn(workspace);
	const created = await workspace.kernel.call<ProjectV1>('project-create', {
		name: 'Vault',
		access: { mode: 'restricted', members: [PERSON] },
	});
	expect(created.success).toBe(true);
	expect((await workspace.kernel.call('scope-set', { project: 'vault' })).success).toBe(true);
	return created.data as ProjectV1;
}

describe('decideAccess', () => {
	// Amended in phase 3's step 1 to `AccessInputV2` (phase 3 specification, 2.1's table): the call's whole
	// actor and the membership, `local` here, where every actor is a member.
	const project = (access: ProjectV1['access']): ProjectV1 =>
		({ id: 'prj_a', access }) as ProjectV1;
	const human = (id: string) => ({ kind: 'human' as const, id });
	const decide = (actor: ReturnType<typeof human> | undefined, scope: ScopeV1, at?: ProjectV1) =>
		decideAccess({ actor, scope, project: at, membership: LOCAL_MEMBERSHIP, agent: undefined });

	it('allows the workspace with no project, and a workspace-access project to anyone', () => {
		expect(decide(undefined, WORKSPACE)).toEqual({ allowed: true });
		expect(
			decide(human('anyone'), { workspace: 'w', project: 'prj_a' }, project({ mode: 'workspace' }))
				.allowed
		).toBe(true);
	});

	it('refuses a missing project, a mismatched record, and a restricted one without the actor', () => {
		const scope = { workspace: 'w', project: 'prj_a' };
		const restricted = project({ mode: 'restricted', members: ['someone'] });
		expect(decide(human('someone'), scope)).toEqual({ allowed: false, reason: 'project' });
		expect(decide(human('someone'), { ...scope, project: 'prj_b' }, restricted).allowed).toBe(
			false
		);
		expect(decide(undefined, scope, restricted).allowed).toBe(false);
		expect(personKey(undefined) ?? LOCAL_ACTOR).toBe(LOCAL_ACTOR);
		expect(decide(human('someone'), scope, restricted).allowed).toBe(true);
	});
});

describe('P2-E4: each path of 3.2 reaches `context.scope`', () => {
	it('defaults to the active scope, on both interfaces, and takes an explicit one', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		expect((await kernel.call<{ scope: ScopeV1 }>('dual-where')).data?.scope).toEqual(WORKSPACE);
		await kernel.call('scope-set', { project: 'atlas' });
		expect((await kernel.call<{ scope: ScopeV1 }>('dual-where')).data?.scope).toEqual(ATLAS);
		expect((await kernel.agent.call<{ scope: ScopeV1 }>('dual-where')).data?.scope).toEqual(ATLAS);
		const wide = await kernel.call<{ scope: ScopeV1 }>('dual-where', {}, { scope: 'workspace' });
		expect(wide.data?.scope).toEqual(WORKSPACE);
		const beacon = workspace.scopes.beacon;
		const named = await kernel.agent.call<{ scope: ScopeV1 }>('dual-where', {}, { scope: beacon });
		expect(named.data?.scope).toEqual(beacon);
		expect((await lastEntry(workspace)).context?.scope).toEqual(beacon);
	});

	it('gives a nested call the outer effective scope, and a port the active scope', async () => {
		const workspace = await scoped();
		await workspace.kernel.call('scope-set', { project: 'atlas' });
		const nested = await workspace.kernel.call<{ here: ScopeV1; wide: ScopeV1 }>('dual-nested');
		expect(nested.data).toEqual({ here: ATLAS, wide: WORKSPACE });
		// `projects.active()` makes a nested `project-get` of its own in Atlas.
		const parented = (await entries(workspace)).filter(
			(entry) => entry.context?.parent && entry.command === 'dual-where'
		);
		expect(parented.map((entry) => entry.context?.scope)).toEqual([ATLAS, WORKSPACE]);
		const port = await workspace.kernel.appPort('dual').call<{ scope: ScopeV1 }>('dual-where');
		expect(port.data?.scope).toEqual(ATLAS);
	});

	it('refuses a malformed scope as VALIDATION_ERROR, before the journal', async () => {
		const workspace = await scoped();
		const before = (await entries(workspace)).length;
		const result = await workspace.kernel.call(
			'dual-where',
			{},
			{
				scope: { workspace: '' } as ScopeV1,
			}
		);
		expect(result.error?.code).toBe('VALIDATION_ERROR');
		expect(result.error?.details).toMatchObject({ field: 'scope', meta: 'dev.loam/scope' });
		expect((await entries(workspace)).length).toBe(before);
	});

	it("puts the call's effective scope and the change on the event", async () => {
		const workspace = await scoped();
		const events: KernelEvent[] = [];
		workspace.kernel.subscribe((event) => events.push(event));
		await workspace.kernel.call('app-open', { instance: 'solo' });
		await workspace.kernel.call('scope-set', { project: 'atlas' });
		await workspace.kernel.call('solo-where');
		expect(events[0]).toMatchObject({ command: 'app-open', mainChanged: 'push', scope: WORKSPACE });
		expect(events[1]).toMatchObject({
			command: 'scope-set',
			mainChanged: 'push',
			scopeChanged: { from: WORKSPACE, to: ATLAS, left: 'solo', reason: 'scope-set' },
		});
		// A workspace-only app's call, narrowed.
		expect(events[2]).toMatchObject({ command: 'solo-where', scope: WORKSPACE });
		expect(events[2]?.scopeChanged).toBeUndefined();
	});
});

describe("P2-E4: 4.3's switch rules, in applyScopeChange", () => {
	it('keeps a dual-scope app, and leaves a project-only one for the projects section', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('app-open', { instance: 'dual' });
		const kept = await kernel.call('scope-set', { project: 'atlas' });
		expect(kept.data).toMatchObject({ active: 'dual', app: 'kept', previous: null });
		await kernel.call('app-open', { instance: 'tasks' });
		const left = await kernel.call('scope-set', { project: null });
		expect(left.data).toMatchObject({ active: null, app: 'left', previous: ATLAS.project });
		expect((await kernel.call('section-get')).data).toEqual({
			section: 'projects',
			path: '',
			active: null,
		});
		// Its undo goes back, and opens the app it left.
		expect(left.undoCommand).toBe('scope-set');
		expect(left.undoArgs).toEqual({ project: ATLAS.project, app: 'tasks' });
		await kernel.call('scope-set', left.undoArgs);
		expect((await kernel.call<{ active: string }>('app-list')).data?.active).toBe('tasks');
	});

	it('clears every selection on a change of scope, and refuses under a shell modal', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('app-open', { instance: 'dual' });
		await kernel.call('app-selection-set', { instance: 'dual', id: 'a' });
		await kernel.call('scope-set', { project: 'atlas' });
		// Cleared: none, at the level a selection in Atlas defaults to (7.4).
		expect((await kernel.call('app-selection-get', { instance: 'dual' })).data).toEqual({
			id: null,
			level: 'project',
		});
		await kernel.call('modal-open', { title: 'Sure?', body: 'Say so.' });
		const refused = await kernel.call('scope-set', { project: 'beacon' });
		expect(refused.error?.code).toBe('OVERLAY_MODAL_BUSY');
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(ATLAS);
	});

	it('writes `loam.scope`, which view-state-set may not', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		expect((await kernel.call('view-state-get', { id: 'loam.scope' })).data).toEqual({
			id: 'loam.scope',
			state: { project: ATLAS.project },
		});
		const refused = await kernel.call('view-state-set', {
			id: 'loam.scope',
			state: { project: workspace.scopes.beacon.project },
		});
		expect(refused.error?.code).toBe('VIEW_STATE_READ_ONLY');
		expect(refused.error?.suggestion).toContain('scope-set');
	});
});

describe('P2-E4: a person is never locked out of the shell', () => {
	it('lands at workspace level on signing out inside a restricted project, with the shell working throughout', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await enterRestricted(workspace);
		await kernel.call('app-open', { instance: 'dual' });
		await kernel.call('dual-put', { key: 'k', value: 'vault' });
		const events: KernelEvent[] = [];
		kernel.subscribe((event) => events.push(event));
		const out = await kernel.call('auth-sign-out');
		expect(out.success).toBe(true);
		expect(events.at(-1)?.scopeChanged).toMatchObject({ to: WORKSPACE, reason: 'actor' });
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(WORKSPACE);
		expect((await kernel.call('layout-get')).success).toBe(true);
		expect(
			(await kernel.call<{ value: unknown }>('dual-get', { key: 'k' })).data?.value
		).toBeNull();
		expect((await signIn(workspace)).success).toBe(true);
		expect((await kernel.call('scope-set', { project: null })).success).toBe(true);
		const { report } = await replayOf(await entries(workspace));
		expect(report.diverged).toBe(false);
	});

	it('takes an expired session into account at the next call, with no auth command', async () => {
		const time = settableClock(Date.UTC(2026, 10, 3));
		const workspace = await scoped({ clock: time.now });
		await enterRestricted(workspace);
		const vault = (await workspace.kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope;
		time.set(Date.UTC(2026, 10, 3, 2));
		// An app's command keeps the scope it was made in, and line 2 refuses it: no new read succeeds.
		const where = await workspace.kernel.call<{ scope: ScopeV1 }>('dual-where');
		expect(where.error?.code).toBe('PROJECT_NOT_FOUND');
		expect((await lastEntry(workspace)).context?.scope).toEqual(vault);
		// The active scope has left the project, and a shell command that asked for it runs there.
		expect((await workspace.kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(
			WORKSPACE
		);
		expect((await workspace.kernel.call('layout-get')).success).toBe(true);
		const { report } = await replayOf(await entries(workspace));
		expect(report.diverged).toBe(false);
	});

	it('refuses a surface bound to a restricted project once the session ends, and writes nothing', async () => {
		const time = settableClock(Date.UTC(2026, 10, 3));
		const workspace = await scoped({ clock: time.now });
		await enterRestricted(workspace);
		const vault = (await workspace.kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope;
		const surface = workspace.kernel.appPort('dual').surface({ scope: vault as ScopeV1 });
		time.set(Date.UTC(2026, 10, 3, 2));
		const put = await surface.call('dual-put', { key: 'k', value: 'after' });
		expect(put.error?.code).toBe('PROJECT_NOT_FOUND');
		expect(await workspace.store.get('app-dual', 'k')).toBeNull();
		expect((await workspace.store.list('app-dual')).data).toEqual([]);
	});

	it('leaves a restricted project at stage A when the session has already expired', async () => {
		const time = settableClock(Date.UTC(2026, 10, 3));
		const store = new MemoryAdapter();
		const auth = new MockAuthAdapter({ clock: { now: time.now } });
		const first = await scoped({ store, auth, clock: time.now });
		await enterRestricted(first);
		await first.kernel.flush();
		await first.kernel.dispose();
		time.set(Date.UTC(2026, 10, 3, 2));
		// The same adapter, its session now expired, and a boot whose stage B waits: stage A alone chooses.
		const second = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth,
			environment: createFixedEnvironment(),
			host: 'test',
			clock: time.now,
			boot: readBoot(scopedDeployment()) as BootProjectionV2,
			appsLoader: () => new Promise(() => {}),
		});
		kernels.push(second);
		expect((await second.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(WORKSPACE);
		expect((await second.call('layout-get')).success).toBe(true);
	});

	it('moves the active scope to the workspace when the active project is archived, and restores it', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		const archived = await kernel.call<{ project: ProjectV1; scope: ScopeV1 }>('project-archive', {
			project: 'atlas',
		});
		expect(archived.data?.scope).toEqual(WORKSPACE);
		expect(archived.data?.project.status).toBe('archived');
		expect((await kernel.call('project-list')).data).toMatchObject({ total: 1 });
		expect((await kernel.call('project-get', { project: 'atlas' })).success).toBe(true);
		const restored = await kernel.call<{ project: ProjectV1 }>('project-restore', {
			project: 'atlas',
		});
		expect(restored.data?.project.status).toBe('active');
		expect((await replayOf(await entries(workspace))).report.diverged).toBe(false);
	});

	it("answers a restricted project's `@` records as never registered, signed out", async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		const vault = await enterRestricted(workspace);
		await kernel.call('app-open', { instance: 'dual' });
		await kernel.call('layout-set', { sidebar: { width: 300 } });
		const id = `loam.layout.dual@${vault.id}`;
		expect((await kernel.call('view-state-get', { id })).success).toBe(true);
		await kernel.call('auth-sign-out');
		const refused = await kernel.call('view-state-get', { id });
		const never = await kernel.call('view-state-get', { id: 'loam.layout.dual@prj_none' });
		expect(refused.error?.code).toBe('VIEW_STATE_NOT_FOUND');
		expect(refused.error?.message.replace(vault.id, 'x')).toBe(
			never.error?.message.replace('prj_none', 'x')
		);
		const listed = await kernel.call<{ states: Array<{ id: string }> }>('view-state-list');
		expect(listed.data?.states.map((state) => state.id)).not.toContain(id);
		expect(
			(await kernel.call('view-state-set', { id, state: { sidebar: { width: 280 } } })).error?.code
		).toBe('VIEW_STATE_NOT_FOUND');
	});

	it('refuses, in each named-project command, a project the actor may not enter, as a missing one', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		const calls: Array<[string, Record<string, unknown>]> = [
			['scope-set', { project: 'citadel' }],
			['project-get', { project: 'citadel' }],
			['project-update', { project: 'citadel', name: 'Mine' }],
			['project-archive', { project: 'citadel' }],
			['project-restore', { project: 'citadel' }],
		];
		for (const [name, input] of calls) {
			const refused = await kernel.call(name, input);
			const missing = await kernel.call(name, { ...input, project: 'nowhere' });
			expect(refused.error?.code, name).toBe('PROJECT_NOT_FOUND');
			expect(JSON.stringify(refused.error), name).toBe(JSON.stringify(missing.error));
		}
		const list = await kernel.call<{ projects: ProjectV1[] }>('project-list', { status: 'all' });
		expect(list.data?.projects.map((project) => project.slug)).toEqual(['atlas', 'beacon']);
		// A `layout-*` call in a project it may not enter is refused the same way.
		const layout = await kernel.call(
			'layout-get',
			{},
			{
				scope: workspace.scopes.citadel,
			}
		);
		expect(layout.error?.code).toBe('PROJECT_NOT_FOUND');
	});
});

describe('P2-E4: the project commands', () => {
	it('creates a project with a slug from its name, an id off the tape, and the workspace row', async () => {
		const workspace = await scoped({ empty: true });
		const { kernel } = workspace;
		const created = await kernel.call<ProjectV1>('project-create', { name: '  Big Plans! ' });
		expect(created.data).toMatchObject({
			slug: 'big-plans',
			name: '  Big Plans! ',
			icon: 'system/folder',
			status: 'active',
			access: { mode: 'workspace' },
			createdBy: LOCAL_ACTOR,
			workspace: 'personal',
		});
		expect(created.data?.id).toMatch(/^prj_[0-9a-z]{10}$/);
		expect(created.undoCommand).toBe('project-archive');
		expect(await workspace.store.get('workspace', 'personal')).toMatchObject({ id: 'personal' });
		const refusals: Array<[Record<string, unknown>, string]> = [
			// Phase 3's 7.3: one code and one message for a slug held and a reserved one.
			[{ name: 'Again', slug: 'big-plans' }, 'PROJECT_SLUG_UNAVAILABLE'],
			[{ name: 'All', slug: 'all' }, 'PROJECT_SLUG_UNAVAILABLE'],
			[{ name: 'x', slug: 'Bad_Slug' }, 'PROJECT_SLUG_INVALID'],
			[{ name: '' }, 'PROJECT_NAME_INVALID'],
			[{ name: 'x'.repeat(81) }, 'PROJECT_NAME_INVALID'],
			[
				{ name: 'Mine', access: { mode: 'restricted', members: ['someone'] } },
				'PROJECT_MEMBER_SELF_REQUIRED',
			],
			[{ name: 'Iconic', icon: 'nope/none' }, 'VALIDATION_ERROR'],
		];
		for (const [input, code] of refusals) {
			expect((await kernel.call('project-create', input)).error?.code, code).toBe(code);
		}
		expect((await replayOf(await entries(workspace))).report.diverged).toBe(false);
	});

	it('updates name and access with an undo, keeping the slug and raising the epoch', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		const updated = await kernel.call<ProjectV1>('project-update', {
			project: 'atlas',
			name: 'Atlas Two',
			access: { mode: 'restricted', members: [LOCAL_ACTOR] },
		});
		expect(updated.data).toMatchObject({ slug: 'atlas', name: 'Atlas Two', memberEpoch: 1 });
		expect(updated.undoArgs).toEqual({
			project: ATLAS.project,
			name: 'Atlas',
			access: { mode: 'workspace' },
		});
		await kernel.call('project-update', updated.undoArgs);
		expect((await kernel.call<ProjectV1>('project-get', { project: 'atlas' })).data?.name).toBe(
			'Atlas'
		);
	});
});

describe('P2-E4: replay with scope', () => {
	it('replays a scoped session with zero differences, and diffJournals compares context', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		await kernel.call('tasks-add', { task: 't-1', title: 'One' });
		await kernel.call('scope-set', { project: 'beacon' });
		await kernel.call('tasks-complete', { task: 't-1' });
		await kernel.call('dual-put', { key: 'k', value: 'v' }, { scope: 'workspace' });
		const recorded = await entries(workspace);
		expect((await replayOf(recorded)).report.diverged).toBe(false);
		// The same calls in another project differ only in `context`.
		const moved = recorded.map((entry) =>
			entry.command === 'tasks-add'
				? {
						...entry,
						context: { ...entry.context, scope: { workspace: 'personal', project: 'x' } },
					}
				: entry
		);
		const diff = diffJournals(recorded, moved);
		expect(diff.equal).toBe(false);
		expect(diff.firstDifference).toMatchObject({ field: 'context', path: 'scope.project' });
	});

	it('applies the deployment once, never again in a replay, and replays an entry with no scope at the workspace', async () => {
		const workspace = await scoped({ empty: true });
		const recorded = await entries(workspace);
		expect(recorded.map((entry) => entry.command)).toEqual(['workspace-deployment-apply']);
		await workspace.kernel.call('solo-put', { key: 'k', value: 'v' });
		const journal = await entries(workspace);
		// As a journal written before phase 2 has it: no `scope`.
		const old = journal.map((entry) => {
			const { scope: _scope, ...context } = entry.context ?? {};
			return { ...entry, context };
		});
		const { report } = await replayOf(old);
		expect(report.diverged).toBe(false);
		expect(
			report.entries.filter((entry) => entry.command === 'workspace-deployment-apply')
		).toHaveLength(1);
	});

	it('gives a replay the journal’s actor, whatever its one Mock holds', async () => {
		const workspace = await scoped();
		await enterRestricted(workspace);
		await workspace.kernel.call('dual-put', { key: 'k', value: 'v' });
		const recorded = await entries(workspace);
		const signIn = recorded.findIndex((entry) => entry.command === 'auth-sign-in');
		// Drop the sign-in: the replay's Mock stays signed out, and the recorded actor still enters.
		const { report } = await replayOf(
			recorded
				.filter((_entry, index) => index !== signIn)
				.map((entry, index) => ({ ...entry, seq: index + 1 }))
		);
		expect(report.entries.find((entry) => entry.command === 'dual-put')?.status).toBe('same');
	});

	it("forgets the session at a reload, as the Mock's page does, and keeps the persisted scope", async () => {
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const first = await scoped({ store, journal });
		await first.kernel.call('scope-set', { project: 'atlas' });
		await enterRestricted(first);
		await first.kernel.dispose();
		// The reload: the Mock is signed out, so stage A refuses the persisted project.
		const second = await scoped({
			store,
			journal,
			auth: new MockAuthAdapter(),
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
		});
		expect((await second.kernel.call('scope-get')).data).toMatchObject({
			scope: WORKSPACE,
			project: null,
			pending: true,
		});
		expect((await second.kernel.call('scope-set', { project: null })).data).toMatchObject({
			previous: expect.stringMatching(/^prj_/),
		});
		// The active scope was the workspace already; the record follows it, so a reload stays there.
		expect((await second.kernel.call('view-state-get', { id: 'loam.scope' })).data).toEqual({
			id: 'loam.scope',
			state: { project: null },
		});
		expect((await second.kernel.call('scope-get')).data).toMatchObject({ pending: false });
		const { report } = await replayOf(await journal.read());
		expect(report.diverged).toBe(false);
		await second.kernel.flush();
		await second.kernel.dispose();
		const signedIn = new MockAuthAdapter();
		await signedIn.signIn({ method: 'credentials', email: 'person@example.com', password: 'x' });
		const third = await scoped({
			store,
			auth: signedIn,
			clock: createSteppingClock(Date.UTC(2026, 0, 3)),
		});
		expect((await third.kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(
			WORKSPACE
		);
	});
});

describe('P2-E1: (kernel unit) stage B corrects a project layout stage A took from a boot record', () => {
	it("gives the manifest's first layout to a project record cloned from a lying boot record", async () => {
		const store = new MemoryAdapter();
		const first = await scoped({ store });
		await first.kernel.call('scope-set', { project: 'atlas' });
		await first.kernel.call('app-open', { instance: 'dual' });
		await first.kernel.flush();
		await first.kernel.dispose();
		const boot = readBoot(scopedDeployment()) as BootProjectionV2;
		// It says `dual` has a sidebar and an inspector, open; its manifest declares main alone.
		boot.apps = boot.apps.map((app) =>
			app.instance === 'dual'
				? {
						...app,
						scopeLevels: ['workspace', 'project'],
						parts: ['sidebar', 'inspector'],
						layout: { sidebar: { open: true, width: 300 }, inspector: { open: true } },
					}
				: app
		);
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const kernel = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
			boot,
			appsLoader: async () => {
				await held;
				return { deployment: scopedDeployment(), ports: scopedPorts() };
			},
		});
		kernels.push(kernel);
		// Stage A: the project's record, from the boot record.
		const before = await kernel.call<LayoutStateV0>('layout-get');
		expect(before.data?.sidebar.open).toBe(true);
		expect(before.data?.inspector.open).toBe(true);
		release();
		await kernel.startApps();
		const after = await kernel.call<LayoutStateV0>('layout-get');
		expect(after.data?.sidebar.open).toBe(false);
		expect(after.data?.inspector.open).toBe(false);
		const id = `loam.layout.dual@${ATLAS.project}`;
		const opened = await kernel.call('layout-set', { inspector: { open: true } });
		expect(opened.error?.code).toBe('LAYOUT_PART_UNDECLARED');
		expect((await kernel.call('view-state-get', { id })).success).toBe(true);
	});
});

describe('P2-E1: (kernel unit) a project layout a person wrote', () => {
	it('keeps what was written to a project record through stage B', async () => {
		const store = new MemoryAdapter();
		const first = await scoped({ store });
		await first.kernel.call('scope-set', { project: 'atlas' });
		await first.kernel.call('app-open', { instance: 'dual' });
		// Written by a person in Atlas, so stage A reads it from the store.
		expect((await first.kernel.call('layout-set', { sidebar: { width: 333 } })).success).toBe(true);
		await first.kernel.flush();
		await first.kernel.dispose();
		const boot = readBoot(scopedDeployment()) as BootProjectionV2;
		boot.apps = boot.apps.map((app) =>
			app.instance === 'dual'
				? { ...app, scopeLevels: ['workspace', 'project'], parts: ['sidebar'], layout: {} }
				: app
		);
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const kernel = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
			boot,
			appsLoader: async () => {
				await held;
				return { deployment: scopedDeployment(), ports: scopedPorts() };
			},
		});
		kernels.push(kernel);
		expect((await kernel.call<LayoutStateV0>('layout-get')).data?.sidebar.width).toBe(333);
		release();
		await kernel.startApps();
		const after = await kernel.call<LayoutStateV0>('layout-get');
		expect(after.data?.sidebar.width).toBe(333);
	});
});

describe('#861: loam.scope survives a reload made at once', () => {
	it('boots the next page in the project scope-set entered, with no flush, and replays the same', async () => {
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const first = await scoped({ store, journal });
		const atlas = await first.kernel.call('scope-set', { project: 'atlas' });
		expect(atlas.success).toBe(true);
		// A reload that waits for neither `pagehide`'s flush nor the debounce: the first page is still live.
		const second = await scoped({
			store,
			journal,
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
		});
		expect((await second.kernel.call('scope-get')).data).toMatchObject({
			scope: first.scopes.atlas,
			pending: false,
		});
		expect((await second.kernel.call('scope-set', { project: null })).success).toBe(true);
		const { report } = await replayOf(await journal.read());
		expect(report.diverged).toBe(false);
		await second.kernel.dispose();
		await first.kernel.dispose();
	});

	it('writes through the scope a sign-out leaves, which the scope middleware moves after the handler', async () => {
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const first = await scoped({ store, journal });
		const vault = await enterRestricted(first);
		const stored = async () =>
			((await store.get('settings', 'loam.scope')) as { value?: unknown } | null)?.value;
		expect(await stored()).toEqual({ project: vault.id });
		expect((await first.kernel.call('auth-sign-out')).success).toBe(true);
		// The person may no longer enter Vault: the store holds the workspace as soon as the call resolves.
		expect(await stored()).toEqual({ project: null });
		const second = await scoped({
			store,
			journal,
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
		});
		expect((await second.kernel.call('scope-get')).data).toMatchObject({ scope: WORKSPACE });
		await second.kernel.dispose();
		await first.kernel.dispose();
	});
	it('writes through a scope change made by a handler that then throws, and keeps its error', async () => {
		/** A store that refuses project records once `refuse` is set. */
		class RefusingStore extends MemoryAdapter {
			refuse = false;
			override async batchTyped(operations: Parameters<MemoryAdapter['batchTyped']>[0]) {
				if (this.refuse && operations.some((op) => op.table === 'project'))
					throw new Error('HTTP 500: storage refused');
				return super.batchTyped(operations);
			}
		}
		const store = new RefusingStore();
		const first = await scoped({ store });
		expect((await first.kernel.call('scope-set', { project: 'atlas' })).success).toBe(true);
		store.refuse = true;
		// Archiving the active project moves the scope to the workspace, then its record's write throws.
		const archived = await first.kernel.call('project-archive', { project: 'atlas' });
		expect(archived.success).toBe(false);
		expect(archived.error?.code).not.toBe('VIEW_STATE_NOT_SAVED');
		expect((await first.kernel.call('scope-get')).data).toMatchObject({ scope: WORKSPACE });
		// The store holds the scope the kernel is in as soon as the call resolves, with no flush.
		expect(
			((await store.get('settings', 'loam.scope')) as { value?: unknown } | null)?.value
		).toEqual({ project: null });
		await first.kernel.dispose();
	});

	/** A store that can hold project batch writes and hold or refuse `loam.scope` / `loam.apps` writes. */
	class GatedScopeStore extends MemoryAdapter {
		projectHold: Promise<void> | undefined;
		scopeHold: Promise<void> | undefined;
		refuseScope = false;
		scopeAttempts = 0;
		private reachProject: () => void = () => {};
		private reachScope: () => void = () => {};
		projectReached: Promise<void> = new Promise((resolve) => {
			this.reachProject = resolve;
		});
		scopeReached: Promise<void> = new Promise((resolve) => {
			this.reachScope = resolve;
		});
		private async gateViewState(table: string, id: string | undefined): Promise<void> {
			if (table !== 'settings' || id !== 'loam.scope') return;
			this.scopeAttempts++;
			if (this.refuseScope) throw new Error('HTTP 500: storage refused');
			if (this.scopeHold) this.reachScope();
			await this.scopeHold;
		}
		override async update<T>(table: string, id: string, patch: Partial<T>): Promise<T> {
			await this.gateViewState(table, id);
			return super.update(table, id, patch);
		}
		override async create<T>(table: string, data: Partial<T>): Promise<T> {
			await this.gateViewState(table, (data as { id?: string }).id);
			return super.create(table, data);
		}
		override async batch(operations: Parameters<MemoryAdapter['batch']>[0]) {
			if (this.projectHold && operations.some((op) => op.path.startsWith('/project/'))) {
				this.reachProject();
				await this.projectHold;
			}
			// View-state's flush writes its records as one batch of `POST`s (#660).
			for (const operation of operations) {
				await this.gateViewState(
					operation.path.split('/')[1] ?? '',
					(operation.body as { id?: string })?.id
				);
			}
			return super.batch(operations);
		}
		override async batchTyped(operations: Parameters<MemoryAdapter['batchTyped']>[0]) {
			if (this.projectHold && operations.some((op) => op.table === 'project')) {
				this.reachProject();
				await this.projectHold;
			}
			for (const operation of operations) {
				const id =
					'id' in operation
						? operation.id
						: operation.op === 'create'
							? (operation.data.id as string | undefined)
							: undefined;
				await this.gateViewState(operation.table, id);
			}
			return super.batchTyped(operations);
		}
	}

	it('#1679: starts writing through loam.scope and loam.apps when changed, holding concurrent calls before putProject finishes', async () => {
		const store = new GatedScopeStore();
		const journal = new MemoryJournalSink();
		const first = await scoped({ store, journal });
		expect((await first.kernel.call('scope-set', { project: 'atlas' })).success).toBe(true);
		expect((await first.kernel.call('app-open', { instance: 'tasks' })).success).toBe(true);

		let releaseProject!: () => void;
		let releaseScope!: () => void;
		store.projectHold = new Promise((resolve) => {
			releaseProject = resolve;
		});
		store.scopeHold = new Promise((resolve) => {
			releaseScope = resolve;
		});

		const archiving = first.kernel.call('project-archive', { project: 'atlas' });
		try {
			// `project-archive` moved scope and left `tasks`, and is now awaiting `putProject`.
			await store.projectReached;
			// The write-through flush must already be in flight immediately (well before the 300 ms debounce),
			// before `project-archive` returns.
			await Promise.race([
				store.scopeReached,
				new Promise((_, reject) =>
					setTimeout(
						() =>
							reject(
								new Error('loam.scope write did not start while project-archive awaited putProject')
							),
						150
					)
				),
			]);

			// A concurrent call that ends inside that window must wait for the in-flight write-through before journaling.
			let concurrentSettled = false;
			const concurrent = first.kernel.call('layout-get').then((result) => {
				concurrentSettled = true;
				return result;
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(concurrentSettled).toBe(false);
			expect((await journal.read()).some((entry) => entry.command === 'layout-get')).toBe(false);

			// Once the view-state write finishes, the concurrent call resolves and the store already holds the new state,
			// even while `project-archive` is still awaiting `putProject`.
			releaseScope();
			expect((await concurrent).success).toBe(true);
			expect(
				((await store.get('settings', 'loam.scope')) as { value?: unknown } | null)?.value
			).toEqual({ project: null });
			expect(
				((await store.get('settings', 'loam.apps')) as { value?: unknown } | null)?.value
			).toEqual({ active: null, section: 'projects', path: '' });

			// A reload at this point boots into the workspace with `tasks` closed, matching what the concurrent call saw.
			const second = await scoped({
				store,
				journal,
				clock: createSteppingClock(Date.UTC(2026, 0, 2)),
			});
			expect((await second.kernel.call('scope-get')).data).toMatchObject({ scope: WORKSPACE });
			expect(
				(await second.kernel.call<{ active: string | null }>('app-list')).data?.active
			).toBeNull();
			await second.kernel.dispose();
		} finally {
			releaseScope();
			releaseProject();
		}

		const archived = await archiving;
		expect(archived.success).toBe(true);
		expect(archived.warnings ?? []).toEqual([]);
		await first.kernel.dispose();
	});

	it('#1679: warns once when an immediate write-through fails before the handler returns, and retries on the next call', async () => {
		const store = new GatedScopeStore();
		const journal = new MemoryJournalSink();
		const first = await scoped({ store, journal });
		expect((await first.kernel.call('scope-set', { project: 'atlas' })).success).toBe(true);

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			store.refuseScope = true;
			store.scopeAttempts = 0;
			let releaseProject!: () => void;
			store.projectHold = new Promise((resolve) => {
				releaseProject = resolve;
			});

			const archiving = first.kernel.call('project-archive', { project: 'atlas' });
			let attemptsDuringHandler = 0;
			try {
				await store.projectReached;
				// Wait deterministically for the immediate write-through attempt to fail and log while `project-archive`
				// is still awaiting `putProject`.
				await vi.waitFor(() => expect(warn).toHaveBeenCalled());
				attemptsDuringHandler = store.scopeAttempts;
				expect(attemptsDuringHandler).toBeGreaterThan(0);
			} finally {
				releaseProject();
			}
			const archived = await archiving;
			expect(archived.success).toBe(true);
			expect(archived.warnings).toEqual([
				expect.objectContaining({
					code: 'VIEW_STATE_NOT_SAVED',
					details: { records: ['loam.scope'] },
				}),
			]);
			// No redundant second flush inside the same call that already attempted the write.
			expect(store.scopeAttempts).toBe(attemptsDuringHandler);

			// The next call retries and saves the record once the store accepts writes again.
			store.refuseScope = false;
			const read = await first.kernel.call('layout-get');
			expect(read.warnings ?? []).toEqual([]);
			expect(
				((await store.get('settings', 'loam.scope')) as { value?: unknown } | null)?.value
			).toEqual({ project: null });
		} finally {
			warn.mockRestore();
			await first.kernel.dispose();
		}
	});

	it('#1679: queues a second write-through behind an in-flight drain when another record changes meanwhile', async () => {
		const store = new GatedScopeStore();
		const first = await scoped({ store });
		let releaseScope!: () => void;
		store.scopeHold = new Promise((resolve) => {
			releaseScope = resolve;
		});

		const switchCall = first.kernel.call('scope-set', { project: 'atlas' });
		let opened!: Promise<Awaited<ReturnType<typeof first.kernel.call>>>;
		try {
			// Wait until the first flush has started draining `loam.scope` in the store adapter.
			await store.scopeReached;
			// While F1 is draining `loam.scope`, a second call changes `loam.apps`, queuing F2 behind F1.
			let openedSettled = false;
			opened = first.kernel.call('app-open', { instance: 'tasks' }).then((result) => {
				openedSettled = true;
				return result;
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(openedSettled).toBe(false);
		} finally {
			releaseScope();
		}

		expect((await switchCall).success).toBe(true);
		expect((await opened).success).toBe(true);
		expect(
			((await store.get('settings', 'loam.scope')) as { value?: unknown } | null)?.value
		).toEqual({ project: first.scopes.atlas.project });
		expect(
			((await store.get('settings', 'loam.apps')) as { value?: unknown } | null)?.value
		).toEqual({ active: 'tasks', section: null, path: '' });
		await first.kernel.dispose();
	});
});

describe("P2-E8: stage A's scope from the URL (6.3)", () => {
	type Scoped = { scope: ScopeV1; project: ProjectV1 | null; pending: boolean };
	const scopeOf = async (workspace: ScopedWorkspace) =>
		(await workspace.kernel.call<Scoped>('scope-get')).data as Scoped;

	/** A first session that created the projects and left `loam.scope` at `persisted`, then a reload. */
	async function reload(persisted: string | null, initialScope?: { project: string }) {
		const store = new MemoryAdapter();
		const first = await scoped({ store });
		if (persisted !== null) await first.kernel.call('scope-set', { project: persisted });
		await first.kernel.flush();
		await first.kernel.dispose();
		const second = await scoped({
			store,
			auth: new MockAuthAdapter(),
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
			...(initialScope ? { initialScope } : {}),
		});
		return second;
	}

	it("P2-E8: enters the URL's project in memory, and says the record differs until scope-set", async () => {
		const second = await reload(null, { project: 'beacon' });
		const read = await scopeOf(second);
		expect(read).toMatchObject({ scope: second.scopes.beacon, pending: true });
		expect(read.project?.slug).toBe('beacon');
		// Unjournaled: stage A's choice reaches the journal only as the chrome's scope-set.
		expect((await entries(second)).some((entry) => entry.command === 'scope-get')).toBe(false);
		const set = await second.kernel.call('scope-set', { project: read.scope.project as string });
		expect(set.data).toMatchObject({ previous: null, scope: second.scopes.beacon });
		expect(await scopeOf(second)).toMatchObject({ pending: false });
	});

	it('P2-E8: falls back to the persisted record for a slug that is missing or refused, alike', async () => {
		for (const slug of ['nowhere', 'citadel']) {
			const second = await reload('atlas', { project: slug });
			expect(await scopeOf(second)).toMatchObject({ scope: second.scopes.atlas, pending: false });
		}
		const none = await reload(null, { project: 'citadel' });
		expect(await scopeOf(none)).toEqual({
			scope: WORKSPACE,
			workspace: { id: 'personal', name: 'Personal' },
			project: null,
			pending: false,
		});
	});

	/** A session that `setup` left, then a reload whose URL names `initialScope`, on one journal. */
	async function reloadAfter(
		setup: (kernel: LoamKernel) => Promise<unknown>,
		initialScope: { project: string | null }
	) {
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const first = await scoped({ store, journal });
		await setup(first.kernel);
		await first.kernel.flush();
		await first.kernel.dispose();
		const second = await scoped({
			store,
			journal,
			auth: new MockAuthAdapter(),
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
			initialScope,
		});
		return { second, journal };
	}

	it("P2-E8: stage B's scope-set after a URL-driven stage A switches from the record, and replays the same", async () => {
		// A workspace-only app active, and the URL naming Atlas: it leaves, as it does in a replay.
		const solo = await reloadAfter((kernel) => kernel.call('app-open', { instance: 'solo' }), {
			project: 'atlas',
		});
		expect(await scopeOf(solo.second)).toMatchObject({
			scope: solo.second.scopes.atlas,
			pending: true,
		});
		const left = await solo.second.kernel.call('scope-set', {
			project: solo.second.scopes.atlas.project as string,
		});
		expect(left.data).toMatchObject({ app: 'left', active: null, previous: null });
		expect((await solo.second.kernel.call('section-get')).data).toEqual({
			section: 'projects',
			path: '',
			active: null,
		});
		expect((await replayOf(await solo.journal.read())).report.diverged).toBe(false);

		// A dual app with a path, and a selection made before stage B's scope-set: both cleared alike.
		const dual = await reloadAfter(
			async (kernel) => {
				await kernel.call('app-open', { instance: 'dual' });
				await kernel.call('app-route-set', { instance: 'dual', path: 'items/1' });
			},
			{ project: 'atlas' }
		);
		const { kernel } = dual.second;
		await kernel.call('app-selection-set', { instance: 'dual', id: 'row-1' });
		const kept = await kernel.call('scope-set', {
			project: dual.second.scopes.atlas.project as string,
		});
		expect(kept.data).toMatchObject({ app: 'kept', active: 'dual' });
		expect((await kernel.call('section-get')).data).toMatchObject({ path: '', active: 'dual' });
		expect((await kernel.call('app-selection-get', { instance: 'dual' })).data).toEqual({
			id: null,
			level: 'project',
		});
		expect(await scopeOf(dual.second)).toMatchObject({ pending: false });
		expect((await replayOf(await dual.journal.read())).report.diverged).toBe(false);
	});

	it('P2-E8: a workspace-level URL keeps stage A at the workspace, whatever loam.scope records', async () => {
		const { second } = await reloadAfter(
			(kernel) => kernel.call('scope-set', { project: 'atlas' }),
			{
				project: null,
			}
		);
		expect(await scopeOf(second)).toMatchObject({ scope: WORKSPACE, project: null, pending: true });
		const set = await second.kernel.call('scope-set', { project: null });
		expect(set.data).toMatchObject({ previous: second.scopes.atlas.project });
		expect(await scopeOf(second)).toMatchObject({ pending: false });
	});

	it("P2-E8: an app's own app-route-set replaces the URL's entry, and a person's pushes one", async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('app-open', { instance: 'dual' });
		const events: KernelEvent[] = [];
		kernel.subscribe((event) => events.push(event));
		await kernel.call('app-route-set', { instance: 'dual', path: 'a' });
		for (let step = 0; step < 3; step++) {
			const port = await kernel
				.appPort('dual')
				.call('app-route-set', { instance: 'dual', path: `b${step}` });
			expect(port.success).toBe(true);
		}
		expect(events.filter((e) => e.command === 'app-route-set').map((e) => e.mainChanged)).toEqual([
			'push',
			'replace',
			'replace',
			'replace',
		]);
	});

	it('P2-E8: app-close closes a section too, and an app reopened still reports mainChanged', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		const events: KernelEvent[] = [];
		kernel.subscribe((event) => events.push(event));
		await kernel.call('section-open', { section: 'projects' });
		expect((await kernel.call('app-close')).success).toBe(true);
		expect((await kernel.call('section-get')).data).toEqual({
			section: null,
			path: '',
			active: null,
		});
		await kernel.call('app-open', { instance: 'dual' });
		await kernel.call('app-open', { instance: 'dual' });
		expect(
			events.filter((e) => e.command.startsWith('app-')).map((e) => [e.command, e.mainChanged])
		).toEqual([
			['app-close', 'push'],
			['app-open', 'push'],
			['app-open', 'push'],
		]);
		const { report } = await replayOf(await entries(workspace));
		expect(report.diverged).toBe(false);
	});

	it("P2-E8: the boot's switch from a record naming a restricted or an archived project replays the same", async () => {
		// The record names Vault, restricted to the person; the reload signs out and the URL names Atlas.
		const restricted = await reloadAfter(
			async (kernel) => {
				await kernel.call('auth-sign-in', {
					method: 'credentials',
					email: 'person@example.com',
					password: 'x',
				});
				await kernel.call('project-create', {
					name: 'Vault',
					access: { mode: 'restricted', members: [PERSON] },
				});
				await kernel.call('scope-set', { project: 'vault' });
				await kernel.call('app-open', { instance: 'dual' });
			},
			{ project: 'atlas' }
		);
		const events: KernelEvent[] = [];
		restricted.second.kernel.subscribe((event) => events.push(event));
		const atlas = restricted.second.scopes.atlas.project as string;
		expect((await restricted.second.kernel.call('scope-set', { project: atlas })).success).toBe(
			true
		);
		// The record's id reaches the shell's listeners and the local journal, as 6.3 records; no name does.
		const vault = events.find((event) => event.scopeChanged)?.scopeChanged?.from.project;
		expect(vault).toMatch(/^prj_/);
		expect(JSON.stringify(events)).not.toContain('Vault');
		expect((await replayOf(await restricted.journal.read())).report.diverged).toBe(false);

		// The record names Beacon, archived after it was entered.
		const archived = await reloadAfter(
			async (kernel) => {
				await kernel.call('project-archive', { project: 'beacon' });
				await kernel.call('scope-set', { project: 'beacon' });
			},
			{ project: 'atlas' }
		);
		expect(await scopeOf(archived.second)).toMatchObject({ pending: true });
		const set = await archived.second.kernel.call('scope-set', {
			project: archived.second.scopes.atlas.project as string,
		});
		expect(set.data).toMatchObject({ previous: archived.second.scopes.beacon.project });
		expect((await replayOf(await archived.journal.read())).report.diverged).toBe(false);
	});

	it('P2-E8: app-route-set and section-open refuse what the URL cannot hold, as APP_ROUTE_INVALID', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('app-open', { instance: 'dual' });
		for (const path of ['items/', '/items', 'a//b', '..', 'a/./b', 'x'.repeat(1025)]) {
			const route = await kernel.call('app-route-set', { instance: 'dual', path });
			expect(route.error?.code, path).toBe('APP_ROUTE_INVALID');
			const section = await kernel.call('section-open', { section: 'projects', path });
			expect(section.error?.code, path).toBe('APP_ROUTE_INVALID');
		}
		for (const path of ['', 'a/b', 'x'.repeat(1024)]) {
			expect(
				(await kernel.call('section-open', { section: 'documents', path })).success,
				path
			).toBe(true);
		}
		expect((await kernel.call('section-get')).data).toMatchObject({
			section: 'documents',
			active: null,
		});
	});

	it("P2-E8: app-close lands on a project's home inside one, and closing a section is undone by reopening it", async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		await kernel.call('app-open', { instance: 'dual' });
		const inAtlas = await kernel.call('app-close');
		expect(inAtlas.undoCommand).toBe('app-open');
		expect((await kernel.call('section-get')).data).toEqual({
			section: 'projects',
			path: '',
			active: null,
		});
		await kernel.call('scope-set', { project: null });
		await kernel.call('section-open', { section: 'documents', path: 'doc_1' });
		const closed = await kernel.call('app-close');
		expect(closed.undoCommand).toBe('section-open');
		expect(closed.undoArgs).toEqual({ section: 'documents', path: 'doc_1' });
		expect((await kernel.call('section-get')).data).toEqual({
			section: null,
			path: '',
			active: null,
		});
		await kernel.call('section-open', closed.undoArgs);
		// The documents section's path is the active tab's document, and no tab is open (documents
		// specification, 5.1): a path given to section-open is not what the URL shows there.
		expect((await kernel.call('section-get')).data).toMatchObject({
			section: 'documents',
			path: '',
		});
		expect((await replayOf(await entries(workspace))).report.diverged).toBe(false);
	});

	it("P2-E8: section-get holds main's section, path and active app, unjournaled", async () => {
		const workspace = await scoped();
		await workspace.kernel.call('app-open', { instance: 'dual' });
		await workspace.kernel.call('app-route-set', { instance: 'dual', path: 'items/a b' });
		expect((await workspace.kernel.call('section-get')).data).toEqual({
			section: null,
			path: 'items/a b',
			active: 'dual',
		});
		expect((await entries(workspace)).some((entry) => entry.command === 'section-get')).toBe(false);
	});
});

describe('P2-E3: (kernel unit) what the rail and the parts read in a project (7.1, 7.4, 7.6)', () => {
	it('keeps the level a selection was made at, defaulting to the call’s for an app that takes one', async () => {
		const { kernel } = await scoped();
		await kernel.call('scope-set', { project: 'atlas' });
		await kernel.call('app-open', { instance: 'dual' });
		const set = await kernel.call('app-selection-set', { instance: 'dual', id: 'a' });
		expect(set.data).toEqual({ id: 'a', level: 'project' });
		const wide = await kernel.call('app-selection-set', {
			instance: 'dual',
			id: 'w',
			level: 'workspace',
		});
		expect(wide.undoArgs).toEqual({ instance: 'dual', id: 'a', level: 'project' });
		expect((await kernel.call('app-selection-get', { instance: 'dual' })).data).toEqual({
			id: 'w',
			level: 'workspace',
		});
		// A workspace-only app's selection is at the workspace, whatever is active.
		await kernel.call('app-open', { instance: 'solo' });
		expect((await kernel.call('app-selection-set', { instance: 'solo', id: 's' })).data).toEqual({
			id: 's',
			level: 'workspace',
		});
		expect(
			(await kernel.call('app-selection-set', { instance: 'solo', id: 's', level: 'everywhere' }))
				.error?.code
		).toBe('VALIDATION_ERROR');
	});

	it('keeps a status value per instance and scope, and app-get answers for the call’s', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		const port = kernel.appPort('dual');
		await kernel.call('app-open', { instance: 'dual' });
		await port.surface({ scope: ATLAS }).call('status-item-set', { id: 'count', value: '1' });
		await port.surface({ scope: WORKSPACE }).call('status-item-set', { id: 'count', value: '2' });
		const statusIn = async (project: string | null) => {
			await kernel.call('scope-set', { project });
			return (
				await kernel.call<{ statusItems: Record<string, string> }>('app-get', {
					instance: 'dual',
				})
			).data?.statusItems;
		};
		expect(await statusIn('atlas')).toEqual({ count: '1' });
		expect(await statusIn('beacon')).toEqual({});
		expect(await statusIn(null)).toEqual({ count: '2' });
	});

	it('marks a project-only app unavailable with no project, and one listing projects elsewhere', async () => {
		const base = scopedDeployment();
		const { kernel } = await scoped({
			deployment: {
				...base,
				apps: base.apps.map((app) =>
					app.instance === 'dual' ? { ...app, projects: ['atlas'] } : app
				),
			},
		});
		const available = async () =>
			Object.fromEntries(
				((await kernel.call<{ apps: AppSummary[] }>('app-list')).data?.apps ?? []).map((app) => [
					app.instance,
					app.available,
				])
			);
		expect(await available()).toEqual({ tasks: false, dual: true, solo: true });
		await kernel.call('scope-set', { project: 'atlas' });
		expect(await available()).toEqual({ tasks: true, dual: true, solo: true });
		await kernel.call('scope-set', { project: 'beacon' });
		expect(await available()).toEqual({ tasks: true, dual: false, solo: true });
	});
});

describe('P2-E3: (kernel unit) a selection belongs to its scope and its app’s levels (7.4)', () => {
	it('refuses a level the app does not take, and a project level with no project', async () => {
		const { kernel } = await scoped();
		expect(
			(await kernel.call('app-selection-set', { instance: 'solo', id: 's', level: 'project' }))
				.error?.code
		).toBe('VALIDATION_ERROR');
		expect(
			(await kernel.call('app-selection-set', { instance: 'dual', id: 'd', level: 'project' }))
				.error?.code
		).toBe('SCOPE_PROJECT_REQUIRED');
	});

	it('keeps a late selection made in Atlas out of Beacon', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'beacon' });
		await kernel.call('app-open', { instance: 'dual' });
		// A surface made in Atlas, whose call lands after the switch.
		const late = await kernel
			.appPort('dual')
			.surface({ scope: ATLAS })
			.call('app-selection-set', { instance: 'dual', id: 'from-atlas' });
		expect(late.data).toEqual({ id: 'from-atlas', level: 'project' });
		expect((await kernel.call('app-selection-get', { instance: 'dual' })).data).toEqual({
			id: null,
			level: 'project',
		});
		await kernel.call('app-selection-set', { instance: 'dual', id: 'here' });
		expect((await kernel.call('app-selection-get', { instance: 'dual' })).data).toEqual({
			id: 'here',
			level: 'project',
		});
	});
});

describe('P2-E3: (kernel unit) an app that cannot open here, through app-open or scope-set { app } (N3, N5)', () => {
	it('refuses a project-only app with no project, and scope-set { app } to it changes nothing', async () => {
		const { kernel } = await scoped();
		await kernel.call('scope-set', { project: 'atlas' });
		const refused = await kernel.call('scope-set', { project: null, app: 'tasks' });
		expect(refused.error?.code).toBe('SCOPE_PROJECT_REQUIRED');
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(ATLAS);
	});

	it('refuses an undo of a scope-set that would reach an app disabled since, changing nothing', async () => {
		const { kernel } = await scoped();
		await kernel.call('app-open', { instance: 'solo' });
		// A workspace-only app leaves for a project, and the undo names it.
		const left = await kernel.call('scope-set', { project: 'atlas' });
		expect(left.undoArgs).toEqual({ project: null, app: 'solo' });
		await kernel.call('workspace-app-set', { instance: 'solo', enabled: false });
		const undo = await kernel.call(left.undoCommand as string, left.undoArgs);
		expect(undo.error?.code).toBe('APP_DISABLED');
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(ATLAS);
	});

	it('refuses a disabled app in app-open and scope-set { app }, before any switch', async () => {
		const { kernel } = await scoped();
		await kernel.call('workspace-app-set', { instance: 'dual', enabled: false });
		expect((await kernel.call('app-open', { instance: 'dual' })).error?.code).toBe('APP_DISABLED');
		const refused = await kernel.call('scope-set', { project: 'atlas', app: 'dual' });
		expect(refused.error?.code).toBe('APP_DISABLED');
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(WORKSPACE);
	});

	it('opens an app with the switch, main showing it with no section, and reports mainChanged', async () => {
		const { kernel } = await scoped();
		const events: KernelEvent[] = [];
		kernel.subscribe((event) => events.push(event));
		const opened = await kernel.call('scope-set', { project: 'atlas', app: 'tasks' });
		expect(opened.data).toMatchObject({ active: 'tasks' });
		expect((await kernel.call('section-get')).data).toMatchObject({
			section: null,
			active: 'tasks',
		});
		expect(events.find((event) => event.command === 'scope-set')?.mainChanged).toBe('push');
	});

	it('gives a project-only app’s first selection an undo at the project’s level', async () => {
		const { kernel } = await scoped();
		await kernel.call('scope-set', { project: 'atlas' });
		await kernel.call('app-open', { instance: 'tasks' });
		expect((await kernel.call('app-selection-get', { instance: 'tasks' })).data).toEqual({
			id: null,
			level: 'project',
		});
		const set = await kernel.call('app-selection-set', { instance: 'tasks', id: 't-1' });
		expect(set.undoArgs).toEqual({ instance: 'tasks', id: null, level: 'project' });
		expect((await kernel.call(set.undoCommand as string, set.undoArgs)).success).toBe(true);
	});

	it('refuses an unknown app in scope-set { app } before any switch, loam.scope unwritten (F2)', async () => {
		const { kernel } = await scoped();
		const refused = await kernel.call('scope-set', { project: 'atlas', app: 'ghost' });
		expect(refused.error?.code).toBe('APP_NOT_FOUND');
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(WORKSPACE);
		expect((await kernel.call('view-state-get', { id: 'loam.scope' })).data).toMatchObject({
			state: { project: null },
		});
	});

	it('undoes a scope-set that opened an app from none by closing it, as app-close lands (F4)', async () => {
		const { kernel } = await scoped();
		const opened = await kernel.call('scope-set', { project: 'atlas', app: 'tasks' });
		expect(opened.undoArgs).toEqual({ project: null, app: null });
		const undone = await kernel.call(opened.undoCommand as string, opened.undoArgs);
		expect(undone.success).toBe(true);
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(WORKSPACE);
		expect((await kernel.call('section-get')).data).toEqual({
			section: null,
			path: '',
			active: null,
		});
		// Its own undo opens the app in Atlas again.
		expect(undone.undoArgs).toEqual({ project: ATLAS.project, app: 'tasks' });
		// In a project, `app: null` lands on the project's home, as app-close does there.
		await kernel.call('scope-set', { project: 'beacon', app: 'dual' });
		await kernel.call('scope-set', { project: 'atlas', app: null });
		expect((await kernel.call('section-get')).data).toEqual({
			section: 'projects',
			path: '',
			active: null,
		});
	});
});

describe('P2-E3: (kernel unit) a persisted active app that cannot open in the recorded scope is none at boot (F3)', () => {
	/** `dual` listing `projects`, at `generation`. */
	const deployment = (generation: string, projects?: string[]) => {
		const projection = scopedDeployment();
		return {
			...projection,
			generation,
			apps: projection.apps.map((entry) =>
				entry.instance === 'dual' && projects ? { ...entry, projects } : entry
			),
		};
	};

	async function reloadWith(
		setup: (workspace: ScopedWorkspace) => Promise<unknown>,
		first = deployment('scoped'),
		second = first
	) {
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const before = await scoped({ store, journal, deployment: first });
		await setup(before);
		await before.kernel.flush();
		await before.kernel.dispose();
		const after = await scoped({
			store,
			journal,
			deployment: second,
			clock: createSteppingClock(Date.UTC(2026, 0, 2)),
		});
		return { after, journal };
	}

	it('closes an instance a redeploy stopped listing the recorded project in, journaled, and replays', async () => {
		const { after, journal } = await reloadWith(
			async ({ kernel }) => {
				await kernel.call('scope-set', { project: 'atlas' });
				await kernel.call('app-open', { instance: 'dual' });
			},
			deployment('scoped', ['atlas', 'beacon']),
			deployment('scoped-2', ['beacon'])
		);
		const { kernel } = after;
		expect((await kernel.call<{ scope: ScopeV1 }>('scope-get')).data?.scope).toEqual(ATLAS);
		// Landed as a change of scope lands a left app: the project's home.
		expect((await kernel.call('section-get')).data).toEqual({
			section: 'projects',
			path: '',
			active: null,
		});
		const recorded = await journal.read();
		const settled = recorded.filter((entry) => entry.command === 'app-settle');
		expect(settled).toHaveLength(1);
		expect(settled[0]?.result.data).toEqual({ left: 'dual', code: 'SCOPE_PROJECT_REQUIRED' });
		// Right after the apply that dropped the project from the list.
		const commands = recorded.map((entry) => entry.command);
		expect(commands[commands.indexOf('app-settle') - 1]).toBe('workspace-deployment-apply');
		expect((await replayOf(recorded)).report.diverged).toBe(false);
	});

	it('closes a disabled active app at a reload, and journals nothing when the app can open', async () => {
		const disabled = await reloadWith(async ({ kernel }) => {
			await kernel.call('app-open', { instance: 'dual' });
			await kernel.call('workspace-app-set', { instance: 'dual', enabled: false });
		});
		expect((await disabled.after.kernel.call('section-get')).data).toMatchObject({
			active: null,
			section: 'projects',
		});
		const recorded = await disabled.journal.read();
		expect(recorded.find((entry) => entry.command === 'app-settle')?.result.data).toEqual({
			left: 'dual',
			code: 'APP_DISABLED',
		});
		expect((await replayOf(recorded)).report.diverged).toBe(false);

		const kept = await reloadWith(({ kernel }) => kernel.call('app-open', { instance: 'dual' }));
		expect((await kept.after.kernel.call('section-get')).data).toMatchObject({ active: 'dual' });
		expect((await kept.journal.read()).some((entry) => entry.command === 'app-settle')).toBe(false);
	});
});

describe("phase 4's step 4 review: an app's question keeps the scope it opened in (D83)", () => {
	it('closes a dialog opened in one project when the scope moves to another, parked or open', async () => {
		const workspace = await scoped();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		await kernel.call('app-open', { instance: 'dual' });
		const port = kernel.appPort('dual').surface({ scope: workspace.scopes.atlas });
		const opened = await port.call<{ overlayId: string }>('dialog-open', { title: 'In Atlas' });
		expect(opened.success).toBe(true);
		const list = async () =>
			(
				await kernel.call<{ overlays: Array<{ overlayId: string; scope?: ScopeV1 }> }>(
					'overlay-list'
				)
			).data?.overlays ?? [];
		expect((await list())[0]?.scope).toEqual(workspace.scopes.atlas);
		const closed = kernel.appPort('dual').waitOverlay(opened.data?.overlayId as string);
		await kernel.call('scope-set', { project: 'beacon' });
		await expect(closed).resolves.toMatchObject({ result: 'cancel', reason: 'app-switch' });
		expect(await list()).toEqual([]);
	});
});
