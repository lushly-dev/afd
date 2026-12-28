/**
 * `document-open` and the `editor-*` commands (documents specification, 5.1 to 5.5, 4.2's `document-open`
 * and 11; step 10): D5's kernel half, on the scoped workspace with the `probe` type. A person's and an
 * agent's calls, a surface's port, a reload's `resetSession` and a replay.
 */

import { readFileSync } from 'node:fs';
import { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import type { OverlayRefV1, OverlayV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { DOCUMENT_KIT } from '../late/command-kit.js';
import { LOCAL_MEMBERSHIP } from '../scope/access.js';
import { createScopeRuntime } from '../scope/runtime.js';
import { registerShellState } from '../shell-state.js';
import {
	createScopedWorkspace,
	documentsDeployment,
	documentsPorts,
	replayKernel,
	type ScopedWorkspace,
	type ScopedWorkspaceOptions,
} from '../testing.js';
import type { KernelEvent, LoamKernel } from '../types.js';
import { createEditorParts } from './editor-commands.js';
import { type EditorStateV1, emptyEditorState } from './editor-state.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

async function documents(options: ScopedWorkspaceOptions = {}): Promise<ScopedWorkspace> {
	const workspace = await createScopedWorkspace({
		deployment: documentsDeployment(),
		ports: documentsPorts(),
		// What an agent's call does, not whether it asks (phase 5's 6.1, which `copilot/enforce.test.ts` shows).
		agentsAct: true,
		...options,
	});
	kernels.push(workspace.kernel);
	return workspace;
}

interface EditorRead {
	groups: Array<{
		id: string;
		active: string | null;
		tabs: Array<{
			id: string;
			document: string;
			dirty: boolean;
			pinned: boolean;
			preview: boolean;
		}>;
	}>;
	activeGroup: string;
}

/** A probe document, created by the person at `scope` (default the active one). */
async function probe(
	workspace: ScopedWorkspace,
	title: string,
	scope?: { workspace: string; project?: string }
) {
	const created = await workspace.kernel.call<{ id: string }>(
		'document-create',
		{ type: 'probe', title },
		scope ? { scope } : {}
	);
	expect(created.success, JSON.stringify(created.error)).toBe(true);
	return created.data?.id as string;
}

const editor = async (
	workspace: ScopedWorkspace,
	scope?: { workspace: string; project?: string }
) =>
	(await workspace.kernel.call<EditorRead>('editor-get', {}, scope ? { scope } : {}))
		.data as EditorRead;

const documentsOf = (read: EditorRead) =>
	read.groups.map((group) => group.tabs.map((tab) => tab.document));

describe('P2-D4: changes to one document record at once', () => {
	type Call = () => Promise<{ success: boolean }>;
	/** Two calls started together, in the order given or reversed; their results in the given order. */
	const race = async (calls: [Call, Call], reversed: boolean) =>
		reversed
			? ((await Promise.all([calls[1](), calls[0]()])).reverse() as [
					{ success: boolean },
					{ success: boolean },
				])
			: await Promise.all([calls[0](), calls[1]()]);
	const recordOf = async (workspace: ScopedWorkspace, document: string) =>
		(
			await workspace.kernel.call<{
				status: string;
				title: string;
				tags: string[];
				scope: { project?: string };
			}>('document-get', { document })
		).data;

	it.each([false, true])('P2-D4: a trash and a rename both land, reversed %s', async (reversed) => {
		const workspace = await documents();
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		const [trashed, renamed] = await race(
			[
				() => kernel.agent.call('document-trash', { document: a }),
				() => kernel.call('document-rename', { document: a, title: 'Renamed' }),
			],
			reversed
		);
		const record = await recordOf(workspace, a);
		expect(trashed.success).toBe(true);
		expect(record?.status).toBe('trashed');
		if (renamed.success) expect(record?.title).toBe('Renamed');
	});

	it.each([false, true])('P2-D4: a move and a trash both land, reversed %s', async (reversed) => {
		const workspace = await documents();
		const { kernel, scopes } = workspace;
		const a = await probe(workspace, 'Alpha');
		const [moved, trashed] = await race(
			[
				() => kernel.agent.call('document-move', { document: a, project: 'atlas' }),
				() => kernel.call('document-trash', { document: a }),
			],
			reversed
		);
		const record = await recordOf(workspace, a);
		expect(trashed.success).toBe(true);
		expect(record?.status).toBe('trashed');
		if (moved.success) expect(record?.scope.project).toBe(scopes.atlas.project);
	});

	it.each([false, true])(
		'P2-D4: a restore and an update both land, reversed %s',
		async (reversed) => {
			const workspace = await documents();
			const { kernel } = workspace;
			const a = await probe(workspace, 'Alpha');
			await kernel.call('document-trash', { document: a });
			const [restored, updated] = await race(
				[
					() => kernel.agent.call('document-restore', { document: a }),
					() => kernel.call('document-update', { document: a, tags: ['kept'] }),
				],
				reversed
			);
			const record = await recordOf(workspace, a);
			expect(restored.success).toBe(true);
			expect(record?.status).toBe('active');
			if (updated.success) expect(record?.tags).toEqual(['kept']);
		}
	);

	it('P2-D4: an instance command’s stamp holding a read of the record cannot write it over a rename', async () => {
		// The second read of the record after arming, the stamp's (the first is the instance check's), waits on
		// a gate after reading, as a slow store would: the rename then runs while the stamp holds a stale copy.
		let armed = 0;
		let open: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		class HeldStore extends MemoryAdapter {
			override async get<T>(table: string, id: string): Promise<T | null> {
				const read = await super.get<T>(table, id);
				if (armed > 0 && table === DOCUMENT_KIT.table && --armed === 0) await gate;
				return read;
			}
		}
		const workspace = await documents({ store: new HeldStore() });
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		armed = 2;
		const saved = kernel.agent.call('probe-content-set', { document: a, text: 'Saved' });
		while (armed > 0) await new Promise((resolve) => setTimeout(resolve, 0));
		const renamed = kernel.call('document-rename', { document: a, title: 'Renamed' });
		await new Promise((resolve) => setTimeout(resolve, 10));
		open();
		expect((await saved).success).toBe(true);
		expect((await renamed).success).toBe(true);
		expect((await recordOf(workspace, a))?.title).toBe('Renamed');
	});

	it('P2-D4: an instance save held across a move lands in the new scope or is refused, and leaves no row in the old', async () => {
		// The app's write of its content waits on a gate, as a slow store would, while a move is asked for.
		let hold = false;
		let held = false;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		class HeldWrites extends MemoryAdapter {
			override async batchTyped(...args: Parameters<MemoryAdapter['batchTyped']>) {
				if (hold && args[0].some((operation) => operation.table === 'app-probe')) {
					hold = false;
					held = true;
					await gate;
				}
				return super.batchTyped(...args);
			}
		}
		const workspace = await documents({ store: new HeldWrites() });
		const { kernel, scopes } = workspace;
		const a = await probe(workspace, 'Alpha');
		await kernel.call('probe-content-set', { document: a, text: 'v1' });
		hold = true;
		const saving = kernel.agent.call('probe-content-set', { document: a, text: 'v2-saved' });
		while (!held) await new Promise((resolve) => setTimeout(resolve, 0));
		const moving = kernel.call('document-move', { document: a, project: 'atlas' });
		await new Promise((resolve) => setTimeout(resolve, 10));
		release();
		const [saved, moved] = await Promise.all([saving, moving]);
		expect(moved.success).toBe(true);
		const there = await kernel.call<{ content: { text: string } | null }>(
			'probe-content-get',
			{ document: a },
			{ scope: scopes.atlas }
		);
		if (saved.success) expect(there.data?.content?.text).toBe('v2-saved');
		const rows = (await workspace.store.list<{ scope: { project?: string } }>('app-probe')).data;
		expect(
			rows.filter((row) => JSON.stringify(row).includes(a) && row.scope.project === undefined)
		).toEqual([]);
	});

	it.each([false, true])(
		'P2-D4: an update and a rename both land, reversed %s',
		async (reversed) => {
			const workspace = await documents();
			const { kernel } = workspace;
			const a = await probe(workspace, 'Alpha');
			const [updated, renamed] = await race(
				[
					() => kernel.agent.call('document-update', { document: a, tags: ['kept'] }),
					() => kernel.call('document-rename', { document: a, title: 'Renamed' }),
				],
				reversed
			);
			expect(updated.success).toBe(true);
			expect(renamed.success).toBe(true);
			expect(await recordOf(workspace, a)).toMatchObject({ title: 'Renamed', tags: ['kept'] });
		}
	);
});

describe('P2-D5: the editor commands', () => {
	it('P2-D5: opens, activates, pins, moves and closes, each with its undo, moving the URL as 6.3 says, and replays the same', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const events: KernelEvent[] = [];
		kernel.subscribe((event) => events.push(event));
		const a = await probe(workspace, 'Alpha');
		const b = await probe(workspace, 'Beta');
		const opened = await kernel.call('document-open', { document: a });
		expect(opened.data).toEqual({ tab: 't1', group: 'g1' });
		expect(opened.undoCommand).toBe('editor-close');
		expect(opened.undoArgs).toEqual({ tab: 't1' });
		expect(events.at(-1)).toMatchObject({ command: 'document-open', mainChanged: 'push' });
		await kernel.call('document-open', { document: b, group: 'beside' });
		expect(documentsOf(await editor(workspace))).toEqual([[a], [b]]);
		expect((await kernel.call('section-get')).data).toEqual({
			section: 'documents',
			path: b,
			active: null,
		});

		const activated = await kernel.call('editor-activate', { tab: 't1' });
		expect(activated.data).toEqual({ tab: 't1', previous: 't2' });
		expect(activated.undoArgs).toEqual({ tab: 't2' });
		expect(events.at(-1)).toMatchObject({ command: 'editor-activate', mainChanged: 'replace' });
		expect((await kernel.call('section-get')).data).toMatchObject({ path: a });

		const pinned = await kernel.call('editor-pin', { tab: 't2', pinned: true });
		expect(pinned.undoArgs).toEqual({ tab: 't2', pinned: false });
		// Pinning moves no tab's activity, so the URL stays.
		expect(events.at(-1)?.mainChanged).toBeUndefined();

		const moved = await kernel.call('editor-move', { tab: 't2', group: 'g1' });
		expect(moved.data).toEqual({ tab: 't2', group: 'g1' });
		expect(moved.undoArgs).toEqual({ tab: 't2', group: 'new' });
		expect((await editor(workspace)).groups).toHaveLength(1);

		const closed = await kernel.call('editor-close', { tab: 't2' });
		expect(closed.data).toEqual({
			closed: 't2',
			previous: { document: b, group: 'g1', pinned: true },
		});
		expect(closed.undoCommand).toBe('document-open');
		expect(closed.undoArgs).toEqual({ document: b, preview: false });
		expect(events.at(-1)).toMatchObject({ command: 'editor-close', mainChanged: 'replace' });
		expect((await kernel.call('editor-close', { tab: 't9' })).error?.code).toBe(
			'EDITOR_TAB_UNKNOWN'
		);

		const { report } = await replayKernel(await workspace.journal.read(), {
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});

	it('P2-D5: a dirty tab refuses a close, saying the person has unsaved changes and naming discard: true; a first edit promotes a preview; a reload forgets dirty', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		await kernel.call('document-open', { document: a, preview: true });
		expect((await editor(workspace)).groups[0]?.tabs[0]).toMatchObject({
			preview: true,
			dirty: false,
		});
		await kernel.call('editor-dirty-set', { tab: 't1', dirty: true });
		expect((await editor(workspace)).groups[0]?.tabs[0]).toMatchObject({
			preview: false,
			dirty: true,
		});
		const refused = await kernel.call('editor-close', { tab: 't1' });
		expect(refused.error?.code).toBe('EDITOR_TAB_DIRTY');
		expect(refused.error?.message).toBe('The person has unsaved changes in tab t1');
		expect(refused.error?.suggestion).toContain('Ask the person to save it, then retry');
		expect(refused.error?.suggestion).not.toContain('probe-content-set');
		expect(refused.error?.suggestion).toContain('discard: true');
		await workspace.resetSession();
		expect((await editor(workspace)).groups[0]?.tabs[0]?.dirty).toBe(false);
		await kernel.call('editor-dirty-set', { tab: 't1', dirty: true });
		expect((await kernel.call('editor-close', { tab: 't1', discard: true })).success).toBe(true);
		expect((await kernel.call('editor-dirty-set', { tab: 't1', dirty: true })).error?.code).toBe(
			'EDITOR_TAB_UNKNOWN'
		);
	});

	it("P4-E8: P4-E7: phase 4's 7.3: only the person's own close opens the close prompt, Save, Discard and Cancel, theirs to answer", async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		await kernel.call('document-open', { document: a });
		await kernel.call('editor-dirty-set', { tab: 't1', dirty: true });
		const prompts = async () =>
			((await kernel.call<{ overlays: OverlayV1[] }>('overlay-list')).data?.overlays ?? []).filter(
				(each) => each.kind === 'prompt'
			);
		// An agent's close: EDITOR_TAB_DIRTY as phase 2 has it, and no modal (R8).
		const agents = await kernel.agent.call('editor-close', { tab: 't1' });
		expect(agents.error?.code).toBe('EDITOR_TAB_DIRTY');
		expect(agents.error?.details).toBeUndefined();
		expect(await prompts()).toEqual([]);
		// The person's own: the shell's close prompt, its three answers, Save the default.
		const theirs = await kernel.call('editor-close', { tab: 't1' });
		expect(theirs.error?.code).toBe('EDITOR_TAB_DIRTY');
		const prompt = (theirs.error?.details as { prompt: OverlayRefV1 } | undefined)
			?.prompt as OverlayRefV1;
		expect(prompt).toMatchObject({ kind: 'prompt', owner: 'shell' });
		const [shown] = await prompts();
		expect(shown?.for).toEqual({
			command: 'editor-close',
			kind: 'close',
			tab: 't1',
			scope: { workspace: 'personal' },
			document: a,
		});
		expect(
			(
				shown?.input as
					| { actions?: Array<{ id: string; default?: boolean; tone?: string }> }
					| undefined
			)?.actions
		).toEqual([
			{ id: 'save', label: 'Save', tone: 'primary', default: true },
			{ id: 'discard', label: 'Discard', tone: 'danger' },
			{ id: 'cancel', label: 'Cancel' },
		]);
		// F6: the agent may not answer or even cancel it.
		expect(
			(
				await kernel.agent.call('overlay-dismiss', {
					overlayId: prompt.overlayId,
					result: 'cancel',
				})
			).error?.code
		).toBe('HUMAN_REQUIRED');
		// F6: nor may an unrelated app's port, or the document's own, which is not the close's caller.
		for (const instance of ['dual', 'probe']) {
			const port = kernel.appPort(instance);
			expect(
				(await port.call('overlay-dismiss', { overlayId: prompt.overlayId, result: 'cancel' }))
					.error?.code,
				instance
			).toBe('HUMAN_REQUIRED');
		}
		expect((await prompts()).map(({ overlayId }) => overlayId)).toEqual([prompt.overlayId]);
		// The person's Discard is the answer the chrome hears, then closes with discard: true.
		const answered = await kernel.call<{ result: string }>('overlay-dismiss', {
			overlayId: prompt.overlayId,
			result: 'discard',
		});
		expect(answered.data?.result).toBe('discard');
		expect((await kernel.call('editor-close', { tab: 't1', discard: true })).success).toBe(true);
	});

	it("P2-D5: keeps a record per scope, so Atlas's tabs are not Beacon's and come back on return", async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		await kernel.call('scope-set', { project: 'atlas' });
		const a = await probe(workspace, 'Atlas note');
		await kernel.call('document-open', { document: a });
		await kernel.call('scope-set', { project: 'beacon' });
		expect(documentsOf(await editor(workspace))).toEqual([[]]);
		expect((await kernel.call('section-get')).data).toMatchObject({
			section: 'documents',
			path: '',
		});
		await kernel.call('scope-set', { project: 'atlas' });
		expect(documentsOf(await editor(workspace))).toEqual([[a]]);
		// An agent naming Atlas from the workspace reads Atlas's record, as a replay would.
		await kernel.call('scope-set', { project: null });
		expect(documentsOf(await editor(workspace, workspace.scopes.atlas))).toEqual([[a]]);
	});

	it('P2-D5: a document in another scope switches to it by the switch’s rules, and through a port answers as a missing one', async () => {
		const workspace = await documents();
		const { kernel, scopes } = workspace;
		const a = await probe(workspace, 'Atlas note', scopes.atlas);
		await kernel.call('scope-set', { project: 'beacon' });
		const opened = await kernel.call('document-open', { document: a });
		expect(opened.data).toEqual({
			tab: 't1',
			group: 'g1',
			scope: { from: scopes.beacon, to: scopes.atlas },
		});
		expect((await kernel.call<{ scope: unknown }>('scope-get')).data?.scope).toEqual(scopes.atlas);
		expect(documentsOf(await editor(workspace))).toEqual([[a]]);
		await kernel.call('scope-set', { project: 'beacon' });
		await kernel.call('app-open', { instance: 'probe' });
		const port = kernel.appPort('probe').surface({ scope: scopes.beacon });
		const crossed = await port.call('document-open', { document: a });
		const missing = await port.call('document-open', { document: 'doc_nothinghere' });
		expect(crossed.error?.code).toBe('DOCUMENT_NOT_FOUND');
		expect(JSON.stringify(crossed.error)).toBe(JSON.stringify(missing.error));
		expect((await kernel.call<{ scope: unknown }>('scope-get')).data?.scope).toEqual(scopes.beacon);
	});

	it('P2-D5: through a port, editor-get alone, and document-open only for the active app or the editor owner', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const here = { workspace: 'personal' };
		const a = await probe(workspace, 'Alpha');
		const b = await probe(workspace, 'Beta');
		const port = kernel.appPort('probe').surface({ scope: here });
		expect((await port.call('editor-get')).success).toBe(true);
		for (const name of [
			'editor-activate',
			'editor-close',
			'editor-pin',
			'editor-move',
			'editor-dirty-set',
			'editor-selection-set',
		]) {
			expect(
				(
					await port.call(name, {
						tab: 't1',
						pinned: true,
						group: 'new',
						dirty: true,
						selection: null,
					})
				).error?.code,
				name
			).toBe('CALL_NOT_GRANTED');
		}
		expect((await port.call('document-open', { document: a })).error?.code).toBe(
			'DOCUMENT_OPEN_NOT_ACTIVE'
		);
		// The person opens a probe document: probe is the editor owner, and may open another in its scope.
		await kernel.call('document-open', { document: a });
		const opened = await port.call('document-open', { document: b });
		expect(opened.success).toBe(true);
		expect(documentsOf(await editor(workspace))).toEqual([[a, b]]);
		// `stay` is the person's page's alone: not an app's port, though it runs on the palette's interface, nor a
		// call nested in one of its commands; and neither may mark a tab saved.
		expect(
			(await port.call('document-open', { document: b, stay: 'background' })).error?.code
		).toBe('DOCUMENT_OPEN_STAY_REFUSED');
		const reach = async (command: string, input: unknown) =>
			(
				await port.call<{ answer: { error?: { code: string } } }>('probe-reach', {
					command,
					input,
				})
			).data?.answer.error?.code;
		// Nested in an app's query, a mutation is refused before it reaches `stay`; `person` refuses one with a
		// parent too.
		expect(await reach('document-open', { document: b, stay: 'background' })).toBe(
			'NESTED_MUTATION_REFUSED'
		);
		await kernel.call('editor-dirty-set', { tab: 't2', dirty: true });
		expect(await reach('editor-dirty-set', { tab: 't2', dirty: false })).toBe('CALL_NOT_GRANTED');
		expect((await editor(workspace)).groups[0]?.tabs[1]?.dirty).toBe(true);
	});

	it('P2-D5: the editor owner may open a modal as an active app may, and gives up its overlays when main leaves it', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const here = { workspace: 'personal' };
		const port = kernel.appPort('probe').surface({ scope: here });
		const modal = { title: 'Sure?', body: 'Really.' };
		expect((await port.call('modal-open', modal)).error?.code).toBe('OVERLAY_OWNER_INACTIVE');
		await kernel.call('document-open', { document: await probe(workspace, 'Alpha') });
		const opened = await port.call<{ overlayId: string }>('modal-open', modal);
		expect(opened.success).toBe(true);
		await kernel.call('overlay-dismiss', { overlayId: opened.data?.overlayId, result: 'cancel' });
		await port.call('toast-show', { message: 'Saved' });
		expect(
			(await kernel.call<{ overlays: unknown[] }>('overlay-list')).data?.overlays
		).toHaveLength(1);
		// Leaving the documents section is an app switch for the editor owner (5.4).
		await kernel.call('section-open', { section: 'projects' });
		expect(
			(await kernel.call<{ overlays: unknown[] }>('overlay-list')).data?.overlays
		).toHaveLength(0);
	});

	it('P2-D5: switching between two tabs of the same app during settle keeps its overlays', async () => {
		let holdId: string | undefined;
		let reached!: () => void;
		let go!: () => void;
		const waitReached = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			go = resolve;
		});
		class HeldStore extends MemoryAdapter {
			override async get<T>(table: string, id: string): Promise<T | null> {
				if (table === DOCUMENT_KIT.table && id === holdId) {
					holdId = undefined;
					reached();
					await gate;
				}
				return super.get<T>(table, id);
			}
		}
		const workspace = await documents({ store: new HeldStore() });
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		const b = await probe(workspace, 'Beta');
		const tabA = (await kernel.call<{ tab: string }>('document-open', { document: a })).data
			?.tab as string;
		const tabB = (await kernel.call<{ tab: string }>('document-open', { document: b })).data
			?.tab as string;
		expect((await kernel.call('editor-activate', { tab: tabA })).success).toBe(true);
		const port = kernel.appPort('probe').surface({ scope: { workspace: 'personal' } });
		expect((await port.call('toast-show', { message: 'Saved' })).success).toBe(true);
		expect(
			(await kernel.call<{ overlays: unknown[] }>('overlay-list')).data?.overlays
		).toHaveLength(1);
		holdId = a;
		const pinning = kernel.call('editor-pin', { tab: tabA, pinned: true });
		await waitReached;
		expect((await kernel.call('editor-activate', { tab: tabB })).success).toBe(true);
		go();
		expect((await pinning).success).toBe(true);
		expect(
			(await kernel.call<{ overlays: unknown[] }>('overlay-list')).data?.overlays
		).toHaveLength(1);
	});

	it('P2-D5: trashing a document closes its tabs, and moving one closes them in the scope it leaves', async () => {
		const workspace = await documents();
		const { kernel, scopes } = workspace;
		const events: KernelEvent[] = [];
		kernel.subscribe((event) => events.push(event));
		const a = await probe(workspace, 'Alpha');
		const b = await probe(workspace, 'Beta');
		await kernel.call('document-open', { document: a });
		await kernel.call('document-open', { document: a, group: 'beside' });
		await kernel.call('document-open', { document: b });
		await kernel.call('document-trash', { document: a });
		expect(documentsOf(await editor(workspace))).toEqual([[b]]);
		await kernel.call('document-restore', { document: a });
		expect(documentsOf(await editor(workspace))).toEqual([[b]]);
		const moved = await kernel.call('document-move', { document: b, project: 'atlas' });
		expect(moved.success).toBe(true);
		expect(events.at(-1)).toMatchObject({ command: 'document-move', mainChanged: 'replace' });
		expect(documentsOf(await editor(workspace))).toEqual([[]]);
		expect(documentsOf(await editor(workspace, scopes.atlas))).toEqual([[]]);
	});

	it('P2-D5: a trash or a move waits while a tab of the document is unsaved, an agent cannot mark it saved, and once the person’s page has, it runs', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		await kernel.call('document-open', { document: a });
		await kernel.call('editor-dirty-set', { tab: 't1', dirty: true });
		const content = async () =>
			(await kernel.call('probe-content-get', { document: a })).data as unknown;
		const kept = await content();
		// An agent's trash and move are refused, naming the type's save and an editor-close that saves first.
		const trashed = await kernel.agent.call('document-trash', { document: a });
		expect(trashed.error?.code).toBe('EDITOR_TAB_DIRTY');
		expect(trashed.error?.suggestion).toContain('Ask the person to save it, then retry');
		expect(trashed.error?.suggestion).toContain('editor-close { tab: "t1", discard: true }');
		const moved = await kernel.agent.call('document-move', { document: a, project: 'atlas' });
		expect(moved.error?.code).toBe('EDITOR_TAB_DIRTY');
		// Nor may it mark the tab saved, which would let them through: only the person's page does.
		const marked = await kernel.agent.call('editor-dirty-set', { tab: 't1', dirty: false });
		expect(marked.error?.code).toBe('EDITOR_TAB_DIRTY');
		expect(marked.error?.suggestion).toContain('Ask the person to save it, then retry');
		expect((await editor(workspace)).groups[0]?.tabs[0]?.dirty).toBe(true);
		expect((await kernel.agent.call('editor-dirty-set', { tab: 't1', dirty: true })).success).toBe(
			true
		);
		expect(
			(await kernel.call<{ status: string }>('document-get', { document: a })).data
		).toMatchObject({ status: 'active', scope: { workspace: 'personal' } });
		expect(await content()).toEqual(kept);
		// An agent's close with discard: true closes the tab and keeps the mark, which the chrome's save of the
		// open editor clears from the person's page; until then a trash waits for it.
		expect((await kernel.agent.call('editor-close', { tab: 't1', discard: true })).success).toBe(
			true
		);
		expect(documentsOf(await editor(workspace))).toEqual([[]]);
		const waiting = await kernel.agent.call('document-trash', { document: a });
		expect(waiting.error?.code).toBe('EDITOR_TAB_DIRTY');
		// Its tab is gone, so the suggestion names no editor-close.
		expect(waiting.error?.suggestion).toBe(
			'Its tab is closed: retry once its editor saves them or reopens them in a tab'
		);
		expect(
			(await kernel.agent.call('editor-dirty-set', { tab: 't1', dirty: false })).error?.code
		).toBe('EDITOR_TAB_DIRTY');
		expect((await kernel.call('editor-dirty-set', { tab: 't1', dirty: false })).success).toBe(true);
		// A closed tab takes no new mark.
		expect((await kernel.call('editor-dirty-set', { tab: 't1', dirty: true })).error?.code).toBe(
			'EDITOR_TAB_UNKNOWN'
		);
		expect((await kernel.agent.call('document-trash', { document: a })).success).toBe(true);
	});

	it('P2-D5: the person marking a tab unsaved in the same tick as an agent’s trash ends with the trash refused, the tab kept', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		await kernel.call('document-open', { document: a });
		const [marked, trashed] = await Promise.all([
			kernel.call('editor-dirty-set', { tab: 't1', dirty: true }),
			kernel.agent.call('document-trash', { document: a }),
		]);
		expect(marked.success).toBe(true);
		expect(trashed.error?.code).toBe('EDITOR_TAB_DIRTY');
		expect((await editor(workspace)).groups[0]?.tabs[0]).toMatchObject({
			document: a,
			dirty: true,
		});
		expect(
			(await kernel.call<{ status: string }>('document-get', { document: a })).data?.status
		).toBe('active');
	});

	it('P2-D5: concurrent calls each read the record in the step that writes it, so none undoes another', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const ids: string[] = [];
		for (const title of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']) {
			const id = await probe(workspace, title);
			ids.push(id);
			await kernel.call('document-open', { document: id });
		}
		const tabs = async () => (await editor(workspace)).groups.flatMap((group) => group.tabs);
		const ids_ = async () => (await tabs()).map((tab) => tab.id);
		// Two agents' closes at once both take effect.
		const closed = await Promise.all([
			kernel.agent.call('editor-close', { tab: 't1' }),
			kernel.agent.call('editor-close', { tab: 't2' }),
		]);
		expect(closed.map((each) => each.success)).toEqual([true, true]);
		expect(await ids_()).not.toContain('t1');
		expect(await ids_()).not.toContain('t2');
		// An agent's close racing the person's mark of another tab: the closed tab stays closed, the mark holds.
		await Promise.all([
			kernel.agent.call('editor-close', { tab: 't3' }),
			kernel.call('editor-dirty-set', { tab: 't4', dirty: true }),
		]);
		expect(await ids_()).not.toContain('t3');
		expect((await tabs()).find((tab) => tab.id === 't4')?.dirty).toBe(true);
		// Mutations of distinct tabs at once all take effect.
		const all = await Promise.all([
			kernel.agent.call('editor-pin', { tab: 't5', pinned: true }),
			kernel.agent.call('editor-pin', { tab: 't6', pinned: true }),
			kernel.agent.call('editor-close', { tab: 't7' }),
			kernel.call('editor-dirty-set', { tab: 't8', dirty: true }),
			kernel.agent.call('editor-activate', { tab: 't4' }),
		]);
		expect(all.map((each) => each.success)).toEqual([true, true, true, true, true]);
		const now = await tabs();
		expect(
			now
				.filter((tab) => tab.pinned)
				.map((tab) => tab.id)
				.sort()
		).toEqual(['t5', 't6']);
		expect(now.map((tab) => tab.id)).not.toContain('t7');
		expect(now.find((tab) => tab.id === 't8')?.dirty).toBe(true);
		expect((await editor(workspace)).groups[0]?.active).toBe('t4');
	});

	it('P2-D5: an agent’s trash racing the person’s mark ends one way or the other, never with the tab back unmarked or the mark lost', async () => {
		for (const order of ['trash first', 'mark first'] as const) {
			const workspace = await documents();
			const { kernel } = workspace;
			const a = await probe(workspace, 'Alpha');
			await kernel.call('document-open', { document: a });
			const trash = () => kernel.agent.call('document-trash', { document: a });
			const mark = () => kernel.call('editor-dirty-set', { tab: 't1', dirty: true });
			const [trashed, marked] =
				order === 'trash first'
					? await Promise.all([trash(), mark()])
					: (await Promise.all([mark(), trash()])).reverse();
			const tabs = (await editor(workspace)).groups.flatMap((group) => group.tabs);
			const status = (await kernel.call<{ status: string }>('document-get', { document: a })).data
				?.status;
			if (trashed?.success) {
				expect(marked?.success, order).toBe(false);
				expect(tabs, order).toEqual([]);
				expect(status, order).toBe('trashed');
			} else {
				expect(trashed?.error?.code, order).toBe('EDITOR_TAB_DIRTY');
				expect(marked?.success, order).toBe(true);
				expect(tabs, order).toMatchObject([{ id: 't1', dirty: true }]);
				expect(status, order).toBe('active');
			}
		}
	});

	it('P2-D5: document-open with stay is the person’s page’s alone, and only where main shows: it moves no one', async () => {
		const workspace = await documents();
		const { kernel, scopes } = workspace;
		const a = await probe(workspace, 'Alpha');
		const b = await probe(workspace, 'Beta');
		await kernel.call('document-open', { document: a });
		const refused = await kernel.agent.call('document-open', { document: b, stay: 'background' });
		expect(refused.error?.code).toBe('DOCUMENT_OPEN_STAY_REFUSED');
		// The person's page, in the background, adds a tab and activates nothing.
		expect((await kernel.call('document-open', { document: b, stay: 'background' })).success).toBe(
			true
		);
		const read = await editor(workspace);
		expect(documentsOf(read)).toEqual([[a, b]]);
		expect(read.groups[0]?.active).toBe('t1');
		// Once the person has gone to Atlas, it refuses, and leaves them there.
		await kernel.call('scope-set', { project: scopes.atlas.project });
		const c = await probe(workspace, 'Gamma', { workspace: 'personal' });
		const late = await kernel.call('document-open', { document: c, stay: 'active' });
		expect(late.error?.code).toBe('DOCUMENT_OPEN_STAY_REFUSED');
		expect((await kernel.call<{ scope: unknown }>('scope-get')).data?.scope).toEqual(scopes.atlas);
		expect(documentsOf(await editor(workspace, { workspace: 'personal' }))).toEqual([[a, b]]);
	});

	it('P2-D5: a selection racing a close of its tab is refused, leaving none behind', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		await kernel.call('document-open', { document: await probe(workspace, 'Alpha') });
		const [selected, closed] = await Promise.all([
			kernel.call('editor-selection-set', { tab: 't1', selection: null }),
			kernel.agent.call('editor-close', { tab: 't1' }),
		]);
		expect(closed.success).toBe(true);
		expect(selected.error?.code).toBe('EDITOR_TAB_UNKNOWN');
	});

	it("P2-D5: holds a selection in the binding's shape, unjournaled, and refuses another shape", async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		await kernel.call('document-open', { document: await probe(workspace, 'Alpha') });
		const before = (await workspace.journal.read()).length;
		const held = await kernel.call('editor-selection-set', {
			tab: 't1',
			selection: { kind: 'text-range', start: 2, end: 5 },
		});
		expect(held.data).toEqual({ tab: 't1' });
		expect(
			(await kernel.call('editor-selection-set', { tab: 't1', selection: null })).success
		).toBe(true);
		expect((await workspace.journal.read()).length).toBe(before);
		for (const selection of [
			{ kind: 'item', id: 'x' },
			{ kind: 'text-range', start: 5, end: 2 },
			'text',
		]) {
			expect(
				(await kernel.call('editor-selection-set', { tab: 't1', selection })).error?.code
			).toBe('EDITOR_SELECTION_INVALID');
		}
	});

	it('P2-D5: view-state-set refuses an editor record, naming its commands, and a persisted bad record is ignored', async () => {
		const store = new MemoryAdapter();
		await store.create('settings', {
			id: 'loam.editor',
			category: 'view-state',
			value: { version: 1, groups: [], activeGroup: 'g1', nextTab: 1, nextGroup: 2 },
			updatedAt: new Date(0).toISOString(),
		});
		const workspace = await documents({ store });
		const { kernel } = workspace;
		expect(documentsOf(await editor(workspace))).toEqual([[]]);
		const refused = await kernel.call('view-state-set', {
			id: 'loam.editor',
			state: { version: 1 },
		});
		expect(refused.error?.code).toBe('VIEW_STATE_READ_ONLY');
		expect(refused.error?.suggestion).toContain('editor-*');
	});

	it('P2-D5: opening a document already open activates it, and its undo activates what was active, closing nothing', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const a = await probe(workspace, 'Alpha');
		const b = await probe(workspace, 'Beta');
		await kernel.call('document-open', { document: a });
		await kernel.call('document-open', { document: b });
		const again = await kernel.call('document-open', { document: a });
		expect(again.data).toEqual({ tab: 't1', group: 'g1' });
		expect(again.undoCommand).toBe('editor-activate');
		expect(again.undoArgs).toEqual({ tab: 't2' });
		await kernel.call(again.undoCommand as string, again.undoArgs);
		const after = await editor(workspace);
		expect(documentsOf(after)).toEqual([[a, b]]);
		expect(after.groups[0]?.active).toBe('t2');
		// Opening the active one changes nothing, so it has nothing to undo.
		expect((await kernel.call('document-open', { document: b })).undoCommand).toBeUndefined();
	});

	it('P2-D5: decides a switch from the active scope, whatever scope the call names, and reports only a switch that ran', async () => {
		const workspace = await documents();
		const { kernel, scopes } = workspace;
		const atlasNote = await probe(workspace, 'Atlas note', scopes.atlas);
		const beaconNote = await probe(workspace, 'Beacon note', scopes.beacon);
		// Named Atlas, its own document's scope, while the workspace is active: the screen moves to Atlas.
		const own = await kernel.call(
			'document-open',
			{ document: atlasNote },
			{ scope: scopes.atlas }
		);
		expect(own.data).toMatchObject({
			scope: { from: { workspace: 'personal' }, to: scopes.atlas },
		});
		expect((await kernel.call<{ scope: unknown }>('scope-get')).data?.scope).toEqual(scopes.atlas);
		// Named Atlas, active, for a document in a third scope, Beacon: from Atlas to Beacon.
		const third = await kernel.call(
			'document-open',
			{ document: beaconNote },
			{ scope: scopes.atlas }
		);
		expect(third.data).toMatchObject({ scope: { from: scopes.atlas, to: scopes.beacon } });
		// Named Atlas, not active, for Beacon's document, already active: no switch, and none reported.
		const none = await kernel.call(
			'document-open',
			{ document: beaconNote },
			{ scope: scopes.atlas }
		);
		expect(none.success).toBe(true);
		expect((none.data as { scope?: unknown }).scope).toBeUndefined();
		expect(documentsOf(await editor(workspace, scopes.beacon))).toEqual([[beaconNote]]);
	});

	it.each([
		['from one project to another', 'beacon', 'atlas'],
		['from a project to the workspace', 'atlas', null],
		['within one project', 'atlas', 'atlas'],
	] as const)(
		'P2-D5: a replay of document-open %s answers as the live call did, switch and all (#6223)',
		async (_case, at, home) => {
			const workspace = await documents();
			const { kernel, scopes } = workspace;
			const note = await probe(
				workspace,
				'Note',
				home === null ? { workspace: 'personal' } : scopes[home]
			);
			await kernel.call('scope-set', { project: at });
			const opened = await kernel.call('document-open', { document: note });
			expect(opened.success, JSON.stringify(opened.error)).toBe(true);
			const to = home === null ? { workspace: 'personal' } : scopes[home];
			expect(opened.data).toEqual({
				tab: 't1',
				group: 'g1',
				...(home === at ? {} : { scope: { from: scopes[at], to } }),
			});

			const journal = await workspace.journal.read();
			const open = journal.find((entry) => entry.command === 'document-open');
			expect(open).toBeDefined();
			const { report } = await replayKernel(journal, {
				deployment: documentsDeployment(),
				ports: documentsPorts(),
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
			expect(report.diverged).toBe(false);
			// The handler ran again, rather than the replay answering from its entry.
			expect(report.entries.find(({ seq }) => seq === open?.seq)?.status).toBe('same');
			expect(report.recorded).not.toContain(open?.seq);
		}
	);

	it('P2-D5: an editor owner that is disabled owns nothing, so it cannot raise a modal or open a document', async () => {
		const workspace = await documents();
		const { kernel } = workspace;
		const here = { workspace: 'personal' };
		const port = kernel.appPort('probe').surface({ scope: here });
		const a = await probe(workspace, 'Alpha');
		const b = await probe(workspace, 'Beta');
		await kernel.call('document-open', { document: a });
		expect((await port.call('modal-open', { title: 'Sure?', body: 'Really.' })).success).toBe(true);
		await kernel
			.call<{ overlays: Array<{ overlayId: string }> }>('overlay-list')
			.then((listed) =>
				Promise.all(
					(listed.data?.overlays ?? []).map((overlay) =>
						kernel.call('overlay-dismiss', { overlayId: overlay.overlayId, result: 'cancel' })
					)
				)
			);
		await kernel.call('workspace-app-set', { instance: 'probe', enabled: false });
		expect((await port.call('modal-open', { title: 'Sure?', body: 'Really.' })).error?.code).toBe(
			'OVERLAY_OWNER_INACTIVE'
		);
		expect((await port.call('document-open', { document: b })).error?.code).toBe(
			'DOCUMENT_OPEN_NOT_ACTIVE'
		);
		await kernel.call('workspace-app-set', { instance: 'probe', enabled: true });
		await kernel.call('scope-set', { project: 'atlas' });
		await kernel.call('scope-set', { project: null });
		await kernel.call('section-open', { section: 'documents' });
		// Enabled again, the owner is back: its own document-open works, as it did.
		expect((await port.call('document-open', { document: b })).success).toBe(true);
	});

	it("P2-D5: a restore drops a persisted tab whose document is in another scope, so nothing of it reaches the editor's answers", async () => {
		const store = new MemoryAdapter();
		const first = await documents({ store });
		const atlasNote = await probe(first, 'Atlas note', first.scopes.atlas);
		const mine = await probe(first, 'Mine');
		await first.kernel.call('document-open', { document: mine });
		await first.kernel.flush();
		// The workspace's record, edited outside the shell, names Atlas's document beside the person's own.
		const record = (await store.get<{
			value: { groups: Array<{ tabs: unknown[] }>; nextTab: number };
		}>('settings', 'loam.editor')) as {
			value: { groups: Array<{ tabs: unknown[] }>; nextTab: number };
		};
		record.value.groups[0]?.tabs.push({
			id: 't9',
			document: atlasNote,
			pinned: false,
			preview: false,
		});
		record.value.nextTab = 10;
		await store.update('settings', 'loam.editor', record);
		await first.kernel.dispose();
		const second = await documents({ store });
		const read = await editor(second);
		expect(documentsOf(read)).toEqual([[mine]]);
		expect(JSON.stringify(read)).not.toContain(atlasNote);
		expect(
			(await second.kernel.call('editor-selection-set', { tab: 't9', selection: null })).error?.code
		).toBe('EDITOR_TAB_UNKNOWN');
	});

	it('P2-D5: forgets a document it trusted once a move closes its tabs, so a record naming it again is checked again', async () => {
		const viewState = new ViewStateRegistry({ adapter: new MemoryAdapter() });
		const store = new MemoryAdapter();
		const parts = createEditorParts(
			{
				scope: createScopeRuntime({ id: 'personal', name: 'Personal' }, LOCAL_MEMBERSHIP),
				viewState,
				state: registerShellState(viewState),
				store,
				overlays: {} as never,
				apps: () => ({}) as never,
				lateScope: {} as never,
				shellPerson: () => undefined,
				check: {} as never,
				isMutation: () => true,
				drafts: { dirty: new Map(), selections: new Map() },
			},
			DOCUMENT_KIT
		);
		const here = { workspace: 'personal' };
		await store.create(DOCUMENT_KIT.table, { id: 'doc_x', workspace: 'personal', scope: here });
		// What a read of the store would put there: the workspace's record naming the document.
		const naming: EditorStateV1 = {
			...emptyEditorState(),
			groups: [
				{
					id: 'g1',
					active: 't1',
					tabs: [{ id: 't1', document: 'doc_x', pinned: false, preview: false }],
				},
			],
			nextTab: 2,
		};
		const tabs = () =>
			(viewState.get('loam.editor') as unknown as EditorStateV1).groups.flatMap((group) =>
				group.tabs.map((tab) => tab.document)
			);
		await parts.ensure(undefined);
		viewState.set('loam.editor', naming as never);
		await parts.ensure(undefined);
		expect(tabs()).toEqual(['doc_x']);
		// Moved to Atlas: its tab closes in the scope it left, and that scope trusts it no longer.
		await store.update(DOCUMENT_KIT.table, 'doc_x', { scope: { ...here, project: 'atlas' } });
		await parts.closeDocument('doc_x', here, { traceId: 'move' });
		expect(tabs()).toEqual([]);
		viewState.set('loam.editor', naming as never);
		await parts.ensure(undefined);
		expect(tabs()).toEqual([]);
	});

	it('P2-D5: ensure reads no document once the kernel is disposed, and drops no tab after it (#1673)', async () => {
		/** Parts over a store whose first document read waits for `release`, disposed while it waits. */
		async function held(documents: Array<{ id: string; workspace: string }>, first = false) {
			const viewState = new ViewStateRegistry({ adapter: new MemoryAdapter() });
			const inner = new MemoryAdapter();
			for (const document of documents)
				await inner.create(DOCUMENT_KIT.table, {
					...document,
					scope: { workspace: document.workspace },
				});
			const reads: string[] = [];
			let release = () => {};
			const waiting = new Promise<void>((resolve) => {
				release = resolve;
			});
			let reading = () => {};
			const started = new Promise<void>((resolve) => {
				reading = resolve;
			});
			const store = Object.create(inner) as MemoryAdapter;
			store.get = (async (table: string, id: string) => {
				reads.push(id);
				// Disposed first, a read is the failure, so it is never held: the case fails at once, not by timeout.
				if (reads.length === 1 && !first) {
					reading();
					await waiting;
				}
				return inner.get(table, id);
			}) as MemoryAdapter['get'];
			let disposed = false;
			const parts = createEditorParts(
				{
					scope: createScopeRuntime({ id: 'personal', name: 'Personal' }, LOCAL_MEMBERSHIP),
					viewState,
					state: registerShellState(viewState),
					store,
					overlays: {} as never,
					apps: () => ({}) as never,
					lateScope: {} as never,
					shellPerson: () => undefined,
					check: {} as never,
					isMutation: () => true,
					drafts: { dirty: new Map(), selections: new Map() },
					disposed: () => disposed,
				},
				DOCUMENT_KIT
			);
			await parts.ensure(undefined);
			// What a read of the store would put there: the workspace's record naming each document, unread.
			const naming: EditorStateV1 = {
				...emptyEditorState(),
				groups: [
					{
						id: 'g1',
						active: 't1',
						tabs: documents.map(({ id }, index) => ({
							id: `t${index + 1}`,
							document: id,
							pinned: false,
							preview: false,
						})),
					},
				],
				nextTab: documents.length + 1,
			};
			viewState.set('loam.editor', naming as never);
			if (first) {
				// Disposed before it reads at all.
				disposed = true;
				await parts.ensure(undefined);
			} else {
				const ensured = parts.ensure(undefined);
				await started;
				disposed = true;
				release();
				await ensured;
			}
			const tabs = (viewState.get('loam.editor') as unknown as EditorStateV1).groups.flatMap(
				(group) => group.tabs.map((tab) => tab.document)
			);
			return { reads, tabs };
		}
		// Two unread documents: the first read is held while the kernel is disposed, and the second never starts.
		const two = await held([
			{ id: 'doc_a', workspace: 'personal' },
			{ id: 'doc_b', workspace: 'personal' },
		]);
		expect(two.reads).toEqual(['doc_a']);
		// One from another workspace, read as the kernel is disposed: its tab is not dropped after the disposal.
		const foreign = await held([{ id: 'doc_c', workspace: 'elsewhere' }]);
		expect(foreign.reads).toEqual(['doc_c']);
		expect(foreign.tabs).toEqual(['doc_c']);
		// Disposed before it starts: it reads nothing.
		expect((await held([{ id: 'doc_d', workspace: 'personal' }], true)).reads).toEqual([]);
	});

	it('P2-D5: the late-editor chunk imports types alone, but its own state module, which imports types alone', () => {
		// A runtime import of what first paint or `late` holds would part their chunks (scope and projects
		// specification, 2.4): `late` hands the chunk what it runs with, in `DOCUMENT_KIT`.
		const imports = (file: string) =>
			readFileSync(new URL(file, import.meta.url), 'utf8').match(/^import\s[^;]*;/gm) ?? [];
		const entry = imports('./editor-commands.ts');
		expect(entry.length).toBeGreaterThan(0);
		expect(
			entry.filter(
				(statement) =>
					!/^import type\s/.test(statement) && !statement.includes("'./editor-state.js'")
			)
		).toEqual([]);
		expect(
			imports('./editor-state.ts').filter((statement) => !/^import type\s/.test(statement))
		).toEqual([]);
		// What opens a connected app's document is a chunk of its own, held to the same (D263).
		expect(
			imports('./connected-open.ts').filter((statement) => !/^import type\s/.test(statement))
		).toEqual([]);
		for (const file of ['./editor-commands.ts', './editor-state.ts', './connected-open.ts']) {
			expect(readFileSync(new URL(file, import.meta.url), 'utf8')).not.toMatch(
				/\bimport\s*\(|^export\s+(\*|\{[^}]*\})\s+from\s/m
			);
		}
	});
});
