// @vitest-environment happy-dom
/** Which agent works in which document, on its row (documents specification, 8.1). */

import type { ActivityV1, KernelEvent } from '@lushly-dev/loam-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelWork, WORK_MS } from './panel-work.js';
import type { LoamTree, LoamTreeNode } from './tree.js';

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('reportError', console.error);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** A panel of one document, `one`, and what tells it of a call there. */
function panel() {
	let tell: (message: ActivityV1) => void = () => {};
	let happen: (event: KernelEvent) => void = () => {};
	const kernel = {
		activity: {
			subscribe: (listener: typeof tell) => {
				tell = listener;
				return Promise.resolve(() => {});
			},
		},
		subscribe: (listener: typeof happen) => {
			happen = listener;
			return () => {};
		},
	};
	/** The panel of the same page, as it is made each time it shows. */
	const open = () => {
		const tree = {
			items: [{ id: 'doc:one', title: 'One' }] as LoamTreeNode[],
			$fastController: { addStyles: () => {} },
			getRootNode: () => ({ host: document.createElement('div') }),
		};
		const work = new PanelWork(
			{ kernel, tree: tree as unknown as LoamTree } as never,
			() => () => {}
		);
		return { work, mark: () => tree.items[0]?.mark };
	};
	const hear = (client: string, call: string, state: ActivityV1['state']) =>
		tell({ call, state, document: 'one', agent: { kind: 'outside', client } } as ActivityV1);
	const event = (what: Partial<KernelEvent>) =>
		happen({
			command: 'session-settle',
			interface: 'palette',
			success: true,
			mutation: true,
			...what,
		});
	return { ...open(), open, hear, event };
}

describe('the dot of an agent at work', () => {
	it('shows while a call goes on and for a minute after the last', () => {
		const { hear, mark } = panel();
		hear('ada', 'a', 'started');
		vi.advanceTimersByTime(WORK_MS * 2);
		expect(mark()).toBe('Ada is working here');
		hear('ada', 'a', 'done');
		vi.advanceTimersByTime(WORK_MS - 1);
		expect(mark()).toBe('Ada is working here');
		vi.advanceTimersByTime(1);
		expect(mark()).toBeUndefined();
	});

	it('is not changed by a refused call of another agent, which was never there', () => {
		const { hear, mark } = panel();
		hear('bert', 'z', 'refused');
		expect(mark()).toBeUndefined();
		hear('ada', 'a', 'started');
		hear('ada', 'a', 'done');
		vi.advanceTimersByTime(WORK_MS - 1);
		hear('bert', 'b', 'refused');
		expect(mark()).toBe('Ada is working here');
		// The minute is still Ada's own.
		vi.advanceTimersByTime(1);
		expect(mark()).toBeUndefined();
		// One that waited for the person and was refused leaves the name of the one that works on.
		hear('ada', 'c', 'started');
		hear('bert', 'd', 'asked');
		expect(mark()).toBe('Bert is working here');
		hear('bert', 'd', 'refused');
		expect(mark()).toBe('Ada is working here');
	});

	it('goes at once when another person is there, and not when the same one changes what they are called', () => {
		for (const gone of [
			{ actorChanged: true, personChanged: true },
			// Where everybody's records are one, a sign-in and a sign-out are the only sign.
			{ command: 'auth-sign-in' },
			{ command: 'auth-sign-out' },
		] as const) {
			const { event, hear, mark } = panel();
			hear('ada', 'a', 'done');
			hear('bert', 'b', 'started');
			event({ command: 'persona-update', personaChanged: true });
			// Their place in the workspace changed, or a sign-in was refused: they are who they were.
			event({ actorChanged: true });
			event({ command: 'auth-sign-in', success: false });
			expect(mark()).toBe('Bert is working here');
			event(gone);
			expect(mark()).toBeUndefined();
			// The minute that ran for the last person's says nothing to this one.
			vi.advanceTimersByTime(WORK_MS);
			expect(mark()).toBeUndefined();
		}
	});

	it('is there again when the panel was taken away and is made again, as is a call that goes on', () => {
		const { work, open, hear, mark } = panel();
		hear('ada', 'a', 'started');
		work.stop();
		const again = open();
		expect(again.mark()).toBe('Ada is working here');
		// What ends while no panel shows has ended.
		again.work.stop();
		hear('ada', 'a', 'done');
		vi.advanceTimersByTime(WORK_MS - 1);
		const third = open();
		expect(third.mark()).toBe('Ada is working here');
		vi.advanceTimersByTime(1);
		expect(third.mark()).toBeUndefined();
		// One taken away is drawn no more.
		expect(mark()).toBe('Ada is working here');
	});

	it('leaves nothing listening where what tells of it did not load, and the next panel asks again', async () => {
		const listening = new Set<unknown>();
		let asked = 0;
		const kernel = {
			activity: {
				subscribe: () => (++asked === 1 ? Promise.reject(new Error('gone')) : Promise.resolve()),
			},
			subscribe: (listener: unknown) => {
				listening.add(listener);
				return () => listening.delete(listener);
			},
		};
		const open = () => {
			const tree = {
				items: [],
				$fastController: { addStyles: () => {} },
				getRootNode: () => ({ host: document.createElement('div') }),
			};
			return new PanelWork({ kernel, tree } as never, () => () => {});
		};
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		open().stop();
		await vi.waitFor(() => expect(report).toHaveBeenCalled());
		expect(listening.size).toBe(0);
		open();
		await Promise.resolve();
		expect(asked).toBe(2);
		expect(listening.size).toBe(1);
	});
});
