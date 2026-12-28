/**
 * @fileoverview The documents section's inspector (documents specification, 5.1 and 10), in the `documents`
 * chunk beside the tree: while the editor area shows, the active tab's type's `inspector` element, native
 * only, in a mount of its plugin made through the app surfaces' `host()`, with a surface port fixed to the
 * document's scope and the document's reference, in the shell's inspector part. `loam.layout.~documents`
 * declares the part while that tab's plugin has a type with one. The inspector hears each change to its
 * document, its links among them, as `documentChanged`, and goes when its tab stops being the active one.
 */

import { Observable, Updates } from '@lushly-dev/fast-element';
import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import type {
	DocumentRecordV1,
	DocumentRefV1,
	DocumentTypeV1,
	LoamEditorElementV1,
} from '@lushly-dev/loam-sdk';
import { isSupportFloorFailure } from '../apps/support-floor.js';
import type { SurfaceHostV1 } from '../editor/editor-frame.js';
import type { LoamMount } from '../elements/mount.js';
import type { LoamShell } from '../elements/shell.js';

interface Held {
	key: string;
	mount: LoamMount | null;
	/** The inspector's plugin, whose own calls its events name as `caller`. */
	instance: string;
	document: string;
}

const held = new WeakMap<LoamShell, Held>();

const heard = new WeakSet<LoamShell>();

/** The active group's active tab's document, from `editor-get`, or undefined with none. */
async function activeDocument(kernel: LoamKernel): Promise<string | undefined> {
	const read = await kernel.call<{
		activeGroup: string;
		groups: Array<{
			id: string;
			active: string | null;
			tabs: Array<{ id: string; document: string }>;
		}>;
	}>('editor-get');
	const state = read.data;
	const group = state?.groups.find((each) => each.id === state.activeGroup);
	return group?.tabs.find((tab) => tab.id === group.active)?.document;
}

function drop(shell: LoamShell, part?: HTMLElement | null): void {
	const was = held.get(shell);
	held.delete(shell);
	if (!was?.mount) return;
	// The part's own heading and empty state again, once nothing of a type shows there (A-S3).
	part?.setAttribute('heading', 'Inspector');
	const empty = part?.querySelector<HTMLElement>('loam-empty-state');
	if (empty) empty.hidden = false;
	try {
		void (was.mount.surface as LoamEditorElementV1 | null)?.dispose?.();
	} catch (cause) {
		reportError(cause);
	}
	was.mount.remove();
}

/**
 * Show the active tab's type's inspector, or none: `shows` is whether the editor area holds main. True when
 * one shows, so the title bar's toggle is offered.
 */
export async function syncInspector(
	shell: LoamShell,
	shows: boolean,
	resync: () => void
): Promise<boolean> {
	const kernel = shell.kernel as LoamKernel;
	const part = shell.shadowRoot?.querySelector<HTMLElement>('loam-inspector');
	if (!heard.has(shell)) {
		heard.add(shell);
		kernel.subscribe((event) => hear(shell, event, resync));
		watchLayout(shell);
	}
	const document = shows ? await activeDocument(kernel) : undefined;
	const read =
		document === undefined
			? undefined
			: await kernel.call<DocumentRecordV1>('document-get', { document });
	const record = read?.success ? read.data : undefined;
	const types = record
		? await kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true })
		: undefined;
	const type = types?.data?.types.find((each) => each.id === record?.type);
	// No other kind has one, and a connected app has no port to ask (D270).
	const element =
		type?.editorKind === 'native'
			? kernel.appPort(type.instance).manifest.ui?.documents?.find((each) => each.id === type.id)
					?.inspector?.element
			: undefined;
	const key =
		record && element
			? `${record.id} ${record.scope.project ?? ''} ${element} ${record.title}`
			: '';
	const was = held.get(shell);
	if (was?.key === key) return !!was.mount;
	// Focus in the inspector it replaces goes with the person: into the editor its open made active, else into
	// the new inspector, else onto the part (5.8; A-B1).
	const focused = !!was?.mount?.matches(':focus-within');
	drop(shell, part);
	if (!part || !record || !type || element === undefined) {
		if (focused) focusAfter(shell);
		// No inspector for the active type: `layout-get` answers the part closed, writing nothing, so the shell hides
		// it, and a note shows it again as the person left it (A-S3; the re-check's B1).
		return false;
	}
	const host = (shell.apps as { host?(): SurfaceHostV1 } | null)?.host?.();
	if (!host) return false;
	const mine: Held = { key, mount: null, document: record.id, instance: type.instance };
	held.set(shell, mine);
	try {
		await host.ensureActivated(type.instance);
	} catch (cause) {
		// Below the support floor the failure is expected and explained where the app opens (D174).
		if (!isSupportFloorFailure(cause)) reportError(cause);
		return false;
	}
	// A later sync took its place while the plugin activated.
	if (held.get(shell) !== mine) return false;
	const reference: DocumentRefV1 = {
		id: record.id,
		type: record.type,
		title: record.title,
		scope: record.scope,
		contentVersion: record.contentVersion,
		binding: record.binding,
		readOnly: false,
	};
	mine.mount = host.createMount(type.instance, element, {
		scope: record.scope,
		document: reference,
	});
	part.setAttribute('heading', `${type.title} details`);
	const empty = part.querySelector<HTMLElement>('loam-empty-state');
	if (empty) empty.hidden = true;
	part.prepend(mine.mount);
	if (focused) focusAfter(shell, mine.mount);
	return true;
}

/** Whether the inspector's own `document-open` came while it held focus, which then follows the document (A-B1). */
let opened = false;

/**
 * Follow the shell's presentation, which every change of width, and every open and close of a part, changes. Each group
 * of the editor area learns that the compact class began or ended, which changes no state the area would hear (5.2;
 * #5558). And focus handed to the page as a drawer closed goes on: the drawer gives focus back to what opened it, which
 * may be the page, gone or hidden, as after an agent's open, a return to a note that reopened it, or a document opened
 * from the sidebar's own, so the active editor takes it, else main (B1, N-1).
 */
function watchLayout(shell: LoamShell): void {
	let was = shell.presentation;
	const handleChange = () => {
		const before = was;
		was = shell.presentation;
		const root = shell.shadowRoot;
		const group = root?.querySelector<HTMLElement & { compact: boolean }>(
			'loam-editor-area:not([hidden]) loam-editor-group'
		);
		if (group && group.compact !== (was.layoutClass === 'compact'))
			void (shell as LoamShell & { editor?: { sync(): Promise<void> } }).editor?.sync();
		for (const name of ['sidebar', 'inspector'] as const) {
			if (before[name] !== 'drawer' || was[name] === 'drawer') continue;
			void Updates.next().then(() => {
				if (root?.querySelector<HTMLElement>(`loam-${name}`)?.hidden) focusEditor(shell);
			});
		}
	};
	Observable.getNotifier(shell).subscribe({ handleChange }, 'presentation');
	// The class may have changed since the area rendered, while this chunk loaded.
	handleChange();
}

/** Whether focus is on the page, or on something hidden, which the browser takes it from only as it next renders. */
function adrift(shell: LoamShell): boolean {
	const doc = shell.ownerDocument;
	let at = doc.activeElement;
	// The deepest: a dialog's or a drawer's own host is `display: contents`, which is never visible itself.
	while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
	return at === doc.body || !at?.checkVisibility();
}

/** Focus left adrift goes to the active editor, else main; focus anything else has taken by then stays there. */
export function focusEditor(shell: LoamShell): void {
	if (adrift(shell)) focusAfter(shell);
}

/**
 * Where focus goes once an inspector that held it is replaced or hidden: into the active tab's editor after the
 * inspector's own open, as Enter on a tab does (5.8), or when no inspector takes its place; else the new
 * inspector's first control; else the part, or main when the part is about to hide (S2). Into a view's frame
 * only after the inspector's own open: when an agent's or a server's call hid the part, focus inside a sandboxed
 * frame would leave the shell's chords, F6 among them, out of the person's reach, so main takes it.
 */
function focusAfter(shell: LoamShell, mount?: LoamMount): void {
	const open = opened;
	opened = false;
	const kernel = shell.kernel as LoamKernel;
	requestAnimationFrame(async () => {
		// With no inspector to take it, the part is about to hide: focus goes to the active editor, else main (S2).
		const read =
			open || !mount
				? await kernel.call<{
						activeGroup: string;
						groups: Array<{ id: string; active: string | null }>;
					}>('editor-get')
				: undefined;
		const active = read?.data?.groups.find((group) => group.id === read.data?.activeGroup)?.active;
		const frame =
			active &&
			shell.shadowRoot?.querySelector<
				HTMLElement & { kind: 'native' | 'view'; focusEditor(): void }
			>(`loam-main loam-editor-frame[data-tab="${active}"]`);
		// Taken meanwhile, as by the palette that closed a drawer: it stays there.
		if (!open && !mount && !adrift(shell)) return;
		// A view still loading takes no focus: main does then.
		if (frame && (open || frame.kind !== 'view')) {
			frame.focusEditor();
			if (!adrift(shell)) return;
		}
		if ((mount?.surface as (HTMLElement & { focusFirst?(): boolean }) | null)?.focusFirst?.())
			return;
		const target = shell.shadowRoot?.querySelector<HTMLElement>(
			mount ? 'loam-inspector' : 'loam-main'
		);
		target?.setAttribute('tabindex', '-1');
		target?.focus();
	});
}

/** A change to the inspector's document or its links reaches it, as an editor's does (5.7). */
function hear(shell: LoamShell, event: KernelEvent, resync: () => void): void {
	const now = held.get(shell);
	const surface = now?.mount?.surface as LoamEditorElementV1 | null | undefined;
	// A mutation's, never a query's: the inspector's own reads are queries, and would read again forever.
	if (!event.success || !event.mutation) return;
	// Only the inspector's own open, from its surface while it holds focus: an agent's never moves focus.
	if (
		event.command === 'document-open' &&
		(event as { caller?: string }).caller === now?.instance &&
		now?.mount?.matches(':focus-within')
	)
		opened = true;
	if (surface && (event.document === now?.document || /^document-/.test(event.command))) {
		try {
			surface.documentChanged?.({
				document: now?.document as string,
				command: event.command,
				...(event.seq !== undefined ? { seq: event.seq } : {}),
			});
		} catch (cause) {
			reportError(cause);
		}
	}
	// The active tab may have changed: the next sync shows its inspector, or none.
	if (
		/^(editor-(activate|close|move)|document-(open|rename|trash|move))$/.test(event.command) ||
		event.scopeChanged
	)
		resync();
}
