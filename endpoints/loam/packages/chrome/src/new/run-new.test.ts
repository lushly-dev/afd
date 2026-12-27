// @vitest-environment happy-dom
/** @fileoverview Making what was chosen in New: as whoever chose it, and what is said when it cannot be (#5769). */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShellPalette } from '../elements/palette-host.js';
import { type NewChoice, type NewHost, runNew } from './new-menu.js';

const note: NewChoice = {
	kind: 'document',
	type: 'memos',
	template: 'blank',
	title: 'Blank note',
	icon: 'note',
	recent: false,
	into: 'One-offs',
};
const own = { ...note, into: undefined };
const drawing = { kind: 'creator', instance: 'draw', command: 'draw-new', title: 'Drawing' };

/** A shell whose person has left by the time `left` is called: that call, and each after it, is refused. */
function hostOf(left?: string) {
	const calls: string[] = [];
	const said: string[] = [];
	let gone = false;
	const call = async (name: string, input?: { message?: string }) => {
		// Asked at the choice, before what is made: where the person is.
		if (name === 'scope-get') return { success: true, data: { scope: { workspace: 'home' } } };
		calls.push(name);
		gone ||= name === left;
		if (gone) return { success: false, error: { code: 'SESSION_CHANGED', message: 'Gone' } };
		if (name === 'toast-show') said.push(input?.message ?? '');
		return name === 'draw-new'
			? { success: false, error: { code: 'FULL', message: 'No room' } }
			: {
					success: true,
					data: { id: 'one', tab: 't1', status: 'active', access: { mode: 'workspace' } },
				};
	};
	const kernel = {
		// Every call of a choice is its person's alone.
		call: (name: string) => Promise.reject(new Error(`${name} was called as whoever is here`)),
		personCall: () => call,
	} as unknown as LoamKernel;
	return { host: { kernel, ownerDocument: document } as unknown as NewHost, calls, said };
}

describe('making what was chosen in New', () => {
	afterEach(() => {
		vi.doUnmock('./run-new.js');
		vi.resetModules();
	});

	it('goes no further once its person has left, and tells the next one nothing', async () => {
		for (const [item, left, made] of [
			[note, 'project-get', ['project-get']],
			[note, 'document-create', ['project-get', 'document-create']],
			[own, 'document-open', ['document-create', 'document-open']],
			[drawing as NewChoice, 'draw-new', ['draw-new']],
		] as const) {
			const { host, calls, said } = hostOf(left);
			await runNew(host, item);
			expect(calls.filter((name) => name !== 'toast-show')).toEqual(made);
			expect(said).toEqual([]);
		}
	});

	it('gives focus to the editor of what it made alone, not to another’s in a tab of the same name', async () => {
		for (const [held, focused] of [
			['one', true],
			['another', false],
		] as const) {
			const { host } = hostOf();
			const editor = document.body.appendChild(document.createElement('button'));
			vi.spyOn(window, 'requestAnimationFrame').mockImplementation((done) => {
				queueMicrotask(() => done(0));
				return 0;
			});
			Object.assign(host, {
				editor: {
					idle: Promise.resolve(),
					lifecycle: [0, new Map([['t1', { document: held, editor }]])],
				},
			});
			await runNew(host, own);
			expect(document.activeElement === editor, held).toBe(focused);
			editor.remove();
		}
		vi.restoreAllMocks();
	});

	it('makes what is chosen in the palette as whoever chose it, though somebody else is here once its code has loaded', async () => {
		let person = 'ines';
		const as: string[] = [];
		const item = { kind: 'creator', instance: 'draw', command: 'draw-new', title: 'Drawing' };
		const answers: Record<string, object> = {
			'palette-search': { items: [] },
			'new-list': { items: [{ ...item, icon: 'draw' }] },
		};
		const callAs = (who: () => string) => async (name: string) => {
			as.push(`${name} ${who()}`);
			return { success: true, data: answers[name] ?? {} };
		};
		const palette = {
			host: undefined as
				| {
						search(q: string): Promise<Array<{ name: string }>>;
						run(name: string): Promise<unknown>;
				  }
				| undefined,
		};
		const shell = {
			kernel: {
				call: callAs(() => person),
				personCall() {
					const mine = person;
					return callAs(() => mine);
				},
				listCommands: () => [],
			},
			palette,
		} as unknown as ConstructorParameters<typeof ShellPalette>[0];
		await new ShellPalette(shell, async () => {}).prepare();
		const [row] = (await palette.host?.search('new')) ?? [];
		const chosen = palette.host?.run(row?.name as string);
		person = 'tom';
		await chosen;
		expect(as.slice(-2)).toEqual(['palette-close ines', 'draw-new ines']);
	});

	it('says why something could not be made', async () => {
		const { host, calls, said } = hostOf();
		await runNew(host, drawing as NewChoice);
		expect(calls).toEqual(['draw-new', 'toast-show']);
		expect(said).toEqual(['Drawing could not be created: No room (FULL)']);
	});

	it('says to reload when its code cannot be loaded', async () => {
		vi.doMock('./run-new.js', () => {
			throw new Error('gone');
		});
		for (const left of [undefined, 'toast-show']) {
			const { host, calls, said } = hostOf(left);
			await runNew(host, note);
			expect(calls).toEqual(['toast-show']);
			expect(said).toEqual(left ? [] : ['Blank note could not be created. Reload the page']);
		}
	});
});
