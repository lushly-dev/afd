/**
 * @fileoverview What the `editor` chunk's controller (`editor.ts`) is built from, apart from itself
 * (documents specification, 5 and 6): `editor-get`'s shape, the chunk's constants and styles, its elements'
 * definition, and the types of a frame's life (5.6). It lives in the same chunk.
 */

import { css, type FASTElement } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { DocumentRecordV1, DocumentRefV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import type { LoamShell } from '../elements/shell.js';
import { editorAreaDefinition, LoamEditorArea } from './editor-area.js';
import { editorFrameDefinition, LoamEditorFrame, type SurfaceHostV1 } from './editor-frame.js';
import { editorGroupDefinition, LoamEditorGroup } from './editor-group.js';
import { holdsDraft } from './group-order.js';
import type { KitRead } from './kit-editors.js';

/** `editor-get`'s answer (5.4): the call's scope's state, with `dirty` per tab. */
export interface EditorReadV1 {
	version: 1;
	groups: Array<{
		id: string;
		active: string | null;
		tabs: Array<{
			id: string;
			document: string;
			pinned: boolean;
			preview: boolean;
			dirty: boolean;
		}>;
	}>;
	activeGroup: string;
}

/** How many native editors a group keeps parked, its oldest dropped through `dispose` (5.6). */
export const PARKED_PER_GROUP = 10;

/** How long the area waits for the app surfaces, which load beside stage B, before a frame fails. */
export const SURFACES_WAIT_MS = 15_000;

/** A single group shares the shell's top row. Split groups keep their own full-width strips.
 * The inspector, when inline, already reserves some or all of the width under the actions. */
export const shellWithEditor = css`
	:host(:not([data-layout-class='compact']):not([data-panel='maximized'])) loam-main[data-room-for-tabs][data-section='documents']:not([route='not-found']):has(> loam-editor-area:not([hidden], [empty]) > loam-editor-group[data-lead]:only-of-type) {
		grid-row: 1 / 3;
		& loam-editor-group::part(strip) {
			block-size: var(--violet-shell-size-titlebar);
			margin-inline-end: var(--_actions-width);
		}
	}
`;

/** Added to `loam-main` from this chunk, so the empty shell's styles do not grow. */
export const mainWithEditor = css`
	:host([data-section='documents']) {
		display: flex;
		flex-direction: column;
		padding: 0;
		overflow: hidden;
	}
	:host([data-section]) .landing {
		display: none;
	}
	:host([data-section][route='not-found']) .landing {
		display: grid;
	}
	:host([route='not-found']) ::slotted(loam-editor-area) {
		display: none;
	}
`;

let defined: Promise<unknown> | undefined;
/** Define the chunk's elements once; FAST's `define` settles later, so it is awaited before any is made. */
export function define(): Promise<unknown> {
	defined ??= Promise.all(
		[
			[LoamEditorArea, editorAreaDefinition],
			[LoamEditorGroup, editorGroupDefinition],
			[LoamEditorFrame, editorFrameDefinition],
		].map(([type, definition]) =>
			customElements.get((definition as { name: string }).name)
				? undefined
				: (type as typeof FASTElement).define(definition as never)
		)
	);
	return defined;
}

/** A document's scope, as a call's option takes it. */
export type ScopeOf = DocumentRecordV1['scope'];

/**
 * Where a frame is (5.6): held by its tab, in `#frames`; parked while its save runs, in `#parking`; leaving,
 * in neither, while a closed, left or reopened frame saves; or gone, once disposed.
 */
export type Place = 'shown' | 'parked' | 'leaving' | 'disposed';
/** Why a frame leaves: another's call closed its tab, it parked as an eleventh editor, or its scope went. */
export type How = 'closed' | 'parked' | 'left';
/**
 * One frame's life: the visit of a scope it was made in, its one place, its editor's edits, a leave asked
 * again, whether its leave's save or reopen is under way, and whether that leave still holds a draft.
 */
export interface Life {
	visit: number;
	place: Place;
	edits: number;
	queued?: How;
	busy?: boolean;
	/**
	 * In `provider` mode, the person signed in when it was made, whose draft it is: no save of it runs while another
	 * person is signed in (phase 3 specification, 4.5; #3157).
	 */
	person?: string | null;
	/** Its leave holds a draft: unsaved as the leave began, and not yet saved, kept or lost. */
	draft?: boolean;
	/** Its edits when the person chose Discard in the modal: discarded while no edit has followed. */
	discard?: number;
	/** The tab its reopen opened for it, which a Discard of its draft closes. */
	opened?: string;
	/** A view's editor whose teardown's save rejected: its edits then, so it is not torn down again unedited (5.6). */
	kept?: number;
	/** A view's editor saving before a move, where the browser has no `moveBefore`, held where it is meanwhile. */
	moving?: boolean;
	/**
	 * Its move back was refused: the group its tab is in, where a placeholder stands for it. It stays where it is
	 * until its own tab moves, and that move saves first or is refused again.
	 */
	refused?: string;
	/** How often its view reloaded on purpose, saved first, moved where the browser has no `moveBefore`. */
	reloads?: number;
	/** Its edits that the save before that reload covered, all of them. */
	savedEdits?: number;
}

/**
 * `frame` in `group`, moved only when it is elsewhere: a view's by `moveBefore` where the browser has it,
 * which keeps its frame's document, as a connected app's page is kept (D270); anything else re-inserted, as a view's is
 * in a browser without it (5.6).
 */
export function place(frame: LoamEditorFrame, group: HTMLElement): void {
	if (frame.parentElement === group) return;
	const move = (group as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void })
		.moveBefore;
	if ((frame.kind === 'view' || connected(frame)) && move && frame.isConnected)
		move.call(group, frame, null);
	else group.append(frame);
}

/** A scope as a key, and whether two are the same. */
export const keyOf = (scope?: ScopeOf): string => `${scope?.workspace} ${scope?.project ?? ''}`;
export const same = (one?: ScopeOf, other?: ScopeOf): boolean => keyOf(one) === keyOf(other);

/** A tab's record, or why `document-get` gave none. */
export type RecordRead = DocumentRecordV1 | { code: string; message: string; suggestion?: string };

/** Main, or the panel when a maximized panel has made main inert, shared through first paint. */
export { focusMain } from '../elements/events.js';

/** The chunk's elements, defined, for a fixture that renders them on their own. */
export const defineEditorElements = (): Promise<unknown> => define();

/** A rejected save's `danger` toast, with its code and suggestion (5.5). */
export { notSaved } from './not-saved.js';

const UNLOADED = {
	code: 'APP_RUNTIME_UNAVAILABLE',
	message: 'The app surfaces did not load',
	suggestion: 'Reload; check that the deployment serves its assets.',
};

/** Open a tab's frame on its record: the type's native or view editor, or a notice saying why there is none. */
export async function openFrame(
	frame: LoamEditorFrame,
	record: RecordRead | undefined,
	types: Map<string, DocumentTypeV1>,
	kernel: LoamKernel,
	hostOf: () => Promise<SurfaceHostV1 | undefined>,
	theme: () => 'light' | 'dark'
): Promise<void> {
	if (!record || !('title' in record)) {
		frame.title = 'This document';
		frame.fail(
			record ?? {
				code: 'DOCUMENT_NOT_FOUND',
				message: 'No document with that id is available to you',
			}
		);
		return;
	}
	frame.record = record;
	frame.title = record.title;
	/** What a chunk of its own shows, or that it did not load. Read off the module, which Vite wraps the shortest (#4668). */
	const late = async (show: () => Promise<unknown>): Promise<void> => {
		try {
			await show();
		} catch (cause) {
			reportError(cause);
			frame.fail(UNLOADED);
		}
	};
	// One that a connected app keeps: the tab says how it stands, with the app off or gone too (D270).
	if (record.source)
		return late(() =>
			import('./connected-document.js').then((made) =>
				made.openConnected(frame, kernel, record, theme)
			)
		);
	const type = types.get(record.type);
	// A kit type's content is the shell's, drawn by its own editors, read-only once its app is gone (phase 7, 13.1).
	if (!type || type.editorKind === 'kit') {
		const read = await kernel.call<KitRead>(
			'document-content-get',
			{ document: record.id },
			{ scope: record.scope }
		);
		const { data } = read;
		if (read.success && data)
			return late(() =>
				import('./kit-editors.js').then((made) => made.openKit(frame, kernel, record, data, type))
			);
		if (type) {
			frame.fail({
				code: read.error?.code ?? 'DOCUMENT_NOT_KIT',
				message: read.error?.message ?? 'This document has no content to show',
				suggestion: read.error?.suggestion,
			});
			return;
		}
	}
	if (!type) {
		frame.fail({
			code: 'DOCUMENT_TYPE_UNAVAILABLE',
			message: `No app this workspace runs provides the document type '${record.type}'`,
			suggestion:
				'List the apps with app-list, or redeploy the app that provides it; the document is kept.',
		});
		return;
	}
	if (record.contentVersion > type.contentVersion) {
		frame.fail({
			code: 'DOCUMENT_CONTENT_VERSION_NEWER',
			message: `This document was written by a newer version of '${type.app}', so it is not opened here`,
			suggestion: 'Update the app; nothing is overwritten.',
		});
		return;
	}
	const port = kernel.appPort(type.instance);
	const declared = port.manifest.ui?.documents?.find((each) => each.id === type.id);
	const { element, resource } = (declared?.editor ?? {}) as { element?: string; resource?: string };
	frame.autosaveMs = declared?.autosave_ms;
	const reference: DocumentRefV1 = {
		id: record.id,
		type: record.type,
		title: record.title,
		scope: record.scope,
		contentVersion: record.contentVersion,
		binding: record.binding,
		readOnly: false,
	};
	// A view's editor: a sandboxed frame of its resource, through the view chunk (5.6).
	if (type.editorKind === 'view' && resource !== undefined)
		return late(async () => {
			const made = await import('../view/view.js');
			frame.openView(
				await made.documentView(port, reference, resource, {
					hostVersion: String(kernel.version),
					theme,
					// A tab's editor is its person's: in `provider` mode it calls as no one else (phase 3's 4.5; #3157).
					person: true,
				})
			);
		});
	const host = element === undefined ? undefined : await hostOf();
	if (!host) {
		frame.fail(UNLOADED);
		return;
	}
	await frame.open(host, type.instance, element as string, reference);
}

/** The app surfaces' way in, once they have loaded beside stage B. */
export async function hostOf(shell: LoamShell): Promise<SurfaceHostV1 | undefined> {
	const until = Date.now() + SURFACES_WAIT_MS;
	while (!shell.apps && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
	return (shell.apps as { host?(): SurfaceHostV1 } | null)?.host?.();
}

/** Each modal of `modals` the kernel's list no longer holds, closed with no answer, answered `cancel`; a failed read answers none. */
export async function lostModals(
	kernel: LoamKernel,
	modals: Map<string, (result: string) => void>
): Promise<void> {
	const open = (await kernel.call<{ overlays: Array<{ overlayId: string }> }>('overlay-list')).data
		?.overlays;
	// A read that failed proves nothing: every modal stays waiting for its answer.
	if (!open) return;
	for (const [id, answer] of modals) {
		if (open.some((each) => each.overlayId === id)) continue;
		modals.delete(id);
		answer('cancel');
	}
}

/** The registry's types, for each tab's editor: what the frame mounts, and its `autosave_ms`. */
export async function readTypes(kernel: LoamKernel): Promise<Map<string, DocumentTypeV1>> {
	const result = await kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', {
		all: true,
	});
	return new Map((result.data?.types ?? []).map((type) => [type.id, type]));
}

/** A tab's record, read once while `records` holds it, or why `document-get` gave none. */
export async function readRecord(
	kernel: LoamKernel,
	records: Map<string, RecordRead>,
	document: string
): Promise<RecordRead> {
	let held = records.get(document);
	if (!held) {
		const result = await kernel.call<DocumentRecordV1>('document-get', { document });
		held =
			result.success && result.data
				? result.data
				: {
						code: result.error?.code ?? 'DOCUMENT_NOT_FOUND',
						message: result.error?.message ?? 'This document is not available',
						suggestion: result.error?.suggestion,
					};
		records.set(document, held);
	}
	return held;
}

export { askClose, CLOSE_PROMPT } from './same-close.js';

/** Whether a frame shows a document that a connected app keeps, whose page Loam does not know to be saved (D270). */
export const connected = (frame: Element | undefined): boolean =>
	!!(frame as LoamEditorFrame | undefined)?.record?.source;

/**
 * A group leaving the area goes, unless it holds a view editor with unsaved work, or a connected app's page, which its
 * frame's removal would end: it stays, hidden, in `holding` until that editor's leave or move settles (5.6), or the page
 * has been told that it goes and has answered (D270).
 */
export function holdGroup(group: HTMLElement, holding: Set<HTMLElement>): void {
	if (!holdsDraft(group) && ![...group.children].some(connected)) {
		group.remove();
		return;
	}
	group.hidden = true;
	group.dataset.held = '';
	holding.add(group);
}

/** Each held group whose frames have all gone. */
export function releaseGroups(holding: Set<HTMLElement>): void {
	for (const group of holding) {
		if (group.querySelector('loam-editor-frame')) continue;
		group.remove();
		holding.delete(group);
	}
}

/** Whether `frame` must save before it leaves `from` for `to`: a view editor with unsaved work, which moving would reload where the browser has no `moveBefore` (5.6). */
export const savesToMove = (frame: LoamEditorFrame, from: HTMLElement, to: HTMLElement): boolean =>
	frame.kind === 'view' && frame.dirty && from !== to && !('moveBefore' in Element.prototype);

export { placeGroup } from './group-order.js';

/** `tab` in `state`, or undefined. */
export const tabIn = (state: EditorReadV1 | null, tab: string) =>
	state?.groups.flatMap((group) => group.tabs).find((each) => each.id === tab);

/** The active group's active tab. */
export const activeTab = (state: EditorReadV1 | null): string | null | undefined =>
	state?.groups.find((each) => each.id === state.activeGroup)?.active;

/** Whether the area holds main: connected, and not hidden while an app shows. */
export const shows = (area: HTMLElement): boolean => area.isConnected && !area.hidden;
