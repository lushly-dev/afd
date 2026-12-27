/** @fileoverview Where following an agent outside Loam leads (#5745): what its call works in, when that can be shown. */

import type { ScopeV1 } from '@lushly-dev/loam-sdk';
import type { AgentLineV1, AgentLogKernelV1 } from './log.js';

/** What `editor-get` says of the document that shows. */
interface EditorV1 {
	activeGroup: string;
	groups: ReadonlyArray<{
		id: string;
		active: string | null;
		tabs: ReadonlyArray<{ id: string; document: string }>;
	}>;
}

/**
 * The command that shows what `line` works in: its document, or else its app. Nothing when that shows already, or is not
 * in the project that is open. A document is where its record says, whatever scope the call named, since opening it moves
 * the whole page there.
 */
export async function leadsTo(
	{ document, instance, scope }: Pick<AgentLineV1, 'document' | 'instance' | 'scope'>,
	kernel: Pick<AgentLogKernelV1, 'call'>
): Promise<{ command: string; input: Record<string, unknown> } | undefined> {
	const read = async <T>(command: string, input?: Record<string, unknown>) =>
		(await kernel.call<T>(command, input)).data;
	const here = () =>
		Promise.all([
			read<{ scope: ScopeV1 }>('scope-get'),
			read<{ section: string | null; active: string | null }>('section-get'),
			read<EditorV1>('editor-get'),
		]);
	if (document !== undefined) {
		const record = await read<{ scope: ScopeV1 }>('document-get', { document });
		// Last, so a project the person went to while the document was looked up is the one that counts.
		const [open, main, editor] = await here();
		if (!open || !main || !record || record.scope.project !== open.scope.project) return undefined;
		const group = editor?.groups.find(({ id }) => id === editor.activeGroup);
		const shown = group?.tabs.find(({ id }) => id === group.active)?.document;
		return main.active === null && main.section === 'documents' && shown === document
			? undefined
			: { command: 'document-open', input: { document } };
	}
	if (instance === undefined) return undefined;
	const [open, main] = await here();
	return !open || main?.active === instance || scope?.project !== open.scope.project
		? undefined
		: { command: 'app-open', input: { instance } };
}
