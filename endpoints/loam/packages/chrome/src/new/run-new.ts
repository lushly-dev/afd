/**
 * @fileoverview Making what was chosen in New (documents specification, 7), for the menu, the palette and the Documents
 * page. A chunk of its own, loaded by the first choice.
 */

import type { LoamKernel, ProjectV1, ScopeV1 } from '@lushly-dev/loam-kernel';
import type { CommandResult, DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { waits, whileWaiting } from '../sections/late-answer.js';
import { inToast } from '../sections/move-words.js';
import { notDone } from '../sections/why-words.js';
import type { NewChoice, NewHost } from './new-menu.js';
import { openToAll, sayWhy } from './shared-project.js';

/**
 * Create what `item` names, as the menu does: a template's document, then opened, focus going to its editor;
 * a creator's command. Both are made in `scope`, where the person was when they chose. A failure is a `danger` toast.
 *
 * A connected app makes its own (D271), and may take a minute or never say: the person is told that it is being made, and
 * one who has gone on to something else by then is told where it is, and stays where they are.
 */
export async function makeNew(
	host: NewHost,
	item: NewChoice,
	call: LoamKernel['call'],
	scope?: ScopeV1
): Promise<void> {
	const at = scope && { scope };
	const fail = (error?: CommandResult['error']) =>
		/^DOCUMENT_(OUTCOME|LIST|REFUSED)_/.test(error?.code ?? '')
			? void call('toast-show', {
					tone: 'danger',
					durationMs: SAID_MS,
					message: notDone(`${item.title} could not be created`, error).slice(0, 200),
				})
			: sayWhy(call, `${item.title} could not be created`, error);
	if (item.kind === 'creator') {
		const result = await call(item.command, {}, at);
		if (!result.success) fail(result.error);
		return;
	}
	const { goesOn, end } = waits();
	try {
		const there = item.into ? await openToAll(call) : undefined;
		if (there && !there.success) return fail(there.error);
		const created = await whileWaiting(
			call,
			`Making ${item.title}`,
			call<DocumentRecordV1>(
				'document-create',
				{
					type: item.type,
					template: item.template,
					recent: true,
					...(there?.data && { project: there.data.id }),
				},
				at
			)
		);
		const { data: made } = created;
		if (!created.success || !made) return fail(created.error);
		const stays = made.source ? goesOn : undefined;
		const told = (message: string) =>
			void call('toast-show', {
				tone: 'success',
				message: message.slice(0, 200),
				link: { kind: 'document', document: made.id, scope: made.scope },
			});
		if (stays && !(stays() && (await isAt(call, scope)))) {
			const { data } = await call<ProjectV1>('project-get', { project: made.scope.project });
			return told(inToast((name) => `${name(made.title)} was made in ${name(data?.name ?? '')}`));
		}
		// Wherever the person has gone since, opening it goes there.
		const opened = await call<{ tab: string }>('document-open', {
			document: made.id,
			preview: false,
		});
		if (!opened.success || !opened.data)
			return made.source ? told(`${made.title} was made, and did not open`) : fail(opened.error);
		const found = created.warnings?.find(({ code }) => code === 'DOCUMENT_FOUND');
		if (found) void call('toast-show', { message: `${found.message}. It is open now.` });
		await focusEditor(host, opened.data.tab, made.id, stays);
	} finally {
		end();
	}
}

const SAID_MS = 30_000;

/** Whether the person is still in the project they chose in. */
const isAt = async (call: LoamKernel['call'], scope?: ScopeV1): Promise<boolean> =>
	(await call<{ scope: ScopeV1 }>('scope-get')).data?.scope.project === scope?.project;

/** The editor area's controller, as the editor chunk sets it on the shell, read by its shape alone. */
interface AreaLike {
	readonly idle: Promise<void>;
	readonly lifecycle: readonly [
		unknown,
		ReadonlyMap<string, { document: string; editor?: HTMLElement | null }>,
	];
}

/**
 * Focus the new tab's editor once the area renders it, within two seconds (7). By its document too: a tab's id is its
 * person's alone, and somebody else's of that id may be there by then. A connected app's
 * is asked again until it has focus, since what it shows may be hidden as it changes, and not once the person has gone on
 * (`goesOn`).
 */
async function focusEditor(
	host: NewHost,
	tab: string,
	document: string,
	goesOn?: () => boolean
): Promise<void> {
	const view = host.ownerDocument.defaultView ?? window;
	const waits = () => goesOn?.() ?? true;
	for (let frame = 0; frame < 120 && waits(); frame++) {
		const area = (host as unknown as { editor?: AreaLike }).editor;
		if (area) await area.idle;
		const frame = area?.lifecycle[1].get(tab);
		const editor = frame?.document === document ? frame.editor : undefined;
		if (editor?.isConnected && waits()) {
			editor.focus();
			if (!goesOn || editor.matches(':focus-within')) return;
		}
		await new Promise((resolve) => view.requestAnimationFrame(resolve));
	}
}
