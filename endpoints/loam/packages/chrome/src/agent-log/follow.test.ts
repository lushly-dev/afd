/** Where following an agent outside Loam leads (#5745). */

import { describe, expect, it } from 'vitest';
import { leadsTo } from './follow.js';

type Shows = { active?: string; section?: string; document?: string };

/** A page open in `project`, or the workspace, showing `shows`, with one document that lives in `at`. */
function page(project: string | undefined, shows: Shows = {}, at?: string) {
	const scope = (id: string | undefined) => ({ workspace: 'w', ...(id ? { project: id } : {}) });
	const answers: Record<string, unknown> = {
		'scope-get': { scope: scope(project) },
		'section-get': { section: shows.section ?? null, active: shows.active ?? null },
		'document-get': { scope: scope(at) },
		'editor-get': {
			activeGroup: 'g2',
			groups: [
				{ id: 'g1', active: 't1', tabs: [{ id: 't1', document: 'doc_other' }] },
				{
					id: 'g2',
					active: shows.document ? 't2' : null,
					tabs: shows.document ? [{ id: 't2', document: shows.document }] : [],
				},
			],
		},
	};
	return {
		call: async (command: string) => ({ success: true, data: answers[command] }),
	} as never;
}

describe('following an agent outside Loam (#5745)', () => {
	const inProject = { workspace: 'w', project: 'p' };

	it('leads to the app a call works in, unless it shows already', async () => {
		const line = { instance: 'pictures', scope: inProject };
		const opens = { command: 'app-open', input: { instance: 'pictures' } };
		expect(await leadsTo(line, page('p'))).toEqual(opens);
		expect(await leadsTo(line, page('p', { active: 'memos' }))).toEqual(opens);
		expect(await leadsTo(line, page('p', { active: 'pictures' }))).toBeUndefined();
	});

	it('leads to a document rather than its app, unless it shows already', async () => {
		const line = { instance: 'studio', document: 'doc_1', scope: inProject };
		const opens = { command: 'document-open', input: { document: 'doc_1' } };
		const documents = { section: 'documents', document: 'doc_1' };
		expect(await leadsTo(line, page('p', {}, 'p'))).toEqual(opens);
		expect(await leadsTo(line, page('p', documents, 'p'))).toBeUndefined();
		// Its tab is the active one, behind an app or another section.
		expect(await leadsTo(line, page('p', { active: 'memos', document: 'doc_1' }, 'p'))).toEqual(
			opens
		);
	});

	it('never leads out of the project that is open', async () => {
		expect(await leadsTo({ instance: 'pictures', scope: inProject }, page('q'))).toBeUndefined();
		expect(
			await leadsTo({ instance: 'pictures', scope: inProject }, page(undefined))
		).toBeUndefined();
		// The call named the open scope, and its document is in another project.
		const line = { document: 'doc_1', scope: { workspace: 'w' } };
		expect(await leadsTo(line, page(undefined, {}, 'p'))).toBeUndefined();
		expect(await leadsTo({ scope: inProject }, page('p'))).toBeUndefined();
	});

	it('stays in the project the person went to while the document was looked up', async () => {
		const [before, after] = [page('p', {}, 'p'), page('q', {}, 'p')] as unknown as Array<{
			call(command: string): Promise<unknown>;
		}>;
		let now = before;
		const kernel = {
			async call(command: string) {
				if (command === 'document-get') {
					await new Promise((resolve) => setTimeout(resolve, 5));
					now = after;
				}
				return now?.call(command);
			},
		};
		const line = { instance: 'studio', document: 'doc_1', scope: inProject };
		expect(await leadsTo(line, kernel as never)).toBeUndefined();
	});
});
