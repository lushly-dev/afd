/** Unit tests for `renderApprovalHealth` branches and app-row flag deduplication (6.3, #3578). */

import { afterEach, describe, expect, it } from 'vitest';
import { type ApprovalHealthRead, renderApprovalHealth } from './autonomy-health.js';

interface FakeNode {
	tag: string;
	attrs: Record<string, string>;
	children: Array<FakeNode | string>;
	hidden: boolean;
	replaceChildren(...nodes: Array<FakeNode | string>): void;
}

function fakeEl(
	tag: string,
	attrs: Record<string, string> = {},
	...children: Array<Node | string>
): HTMLElement {
	const node: FakeNode = {
		tag,
		attrs,
		children: children as unknown as Array<FakeNode | string>,
		hidden: 'hidden' in attrs,
		replaceChildren(...next) {
			node.children = next;
		},
	};
	return node as unknown as HTMLElement;
}

const asFake = (element: HTMLElement): FakeNode => element as unknown as FakeNode;
const textsOf = (node: FakeNode): string[] =>
	node.children.flatMap((child) => (typeof child === 'string' ? [child] : textsOf(child)));

const originalSheet = globalThis.CSSStyleSheet;
afterEach(() => {
	globalThis.CSSStyleSheet = originalSheet;
});

describe('renderApprovalHealth branches and app-row flag deduplication (#3578)', () => {
	it('suppresses duplicate flags on an app row when the flagged command has its own row at the same level', () => {
		const health: ApprovalHealthRead = {
			rows: [
				{
					instance: 'counter',
					command: 'counter-add',
					reason: 'policy',
					acted: 0,
					asked: 52,
					confirmed: 51,
					declined: 1,
					expired: 0,
					suggested: 0,
				},
				{
					instance: 'counter',
					command: 'counter-reset',
					reason: 'policy',
					acted: 0,
					asked: 50,
					confirmed: 49,
					declined: 1,
					expired: 0,
					suggested: 0,
				},
			],
			flags: [
				{
					code: 'APPROVES_NEARLY_ALL',
					instance: 'counter',
					command: 'counter-add',
					message: 'You approve nearly everything here. Consider letting it act',
				},
				{
					code: 'APPROVES_NEARLY_ALL',
					instance: 'counter',
					command: 'counter-reset',
					message: 'You approve nearly everything here. Consider letting it act',
				},
			],
		};
		const commandSlot = fakeEl('div', { hidden: '' });
		const appSlot = fakeEl('div', { hidden: '' });
		const summary = fakeEl('div');
		renderApprovalHealth({
			rowSlots: [
				{
					level: 'workspace',
					row: { instance: 'counter', command: 'counter-add' },
					slot: commandSlot,
				},
				{ level: 'workspace', row: { instance: 'counter' }, slot: appSlot },
			],
			summary,
			workspaceRead: { success: true, data: health },
			titleOf: (id) => (id === 'counter' ? 'Counter' : id),
			el: fakeEl,
		});
		const commandFlags = asFake(commandSlot).children.filter(
			(child): child is FakeNode => typeof child !== 'string' && child.attrs.class === 'flag'
		);
		const appFlags = asFake(appSlot).children.filter(
			(child): child is FakeNode => typeof child !== 'string' && child.attrs.class === 'flag'
		);
		expect(commandFlags.flatMap(textsOf)).toEqual([
			'You approve nearly everything here. Consider letting it act',
		]);
		expect(appFlags.flatMap(textsOf)).toEqual([
			'counter-reset: You approve nearly everything here. Consider letting it act',
		]);
	});

	it('handles failure, missing data, empty 90-day state, unit reason, slot re-hiding, and single stylesheet adoption', () => {
		class StubSheet {
			css = '';
			replaceSync(text: string): void {
				this.css = text;
			}
		}
		globalThis.CSSStyleSheet = StubSheet as unknown as typeof CSSStyleSheet;
		const root = { adoptedStyleSheets: [] as unknown[] } as unknown as ShadowRoot;
		const wsSlot = fakeEl('div', { hidden: '' });
		const projSlot = fakeEl('div', { hidden: '' });
		const summary = fakeEl('div');

		// Workspace succeeds with a unit-reason row, project read fails.
		renderApprovalHealth({
			root,
			rowSlots: [
				{ level: 'workspace', row: { instance: 'counter', command: 'counter-add' }, slot: wsSlot },
				{ level: 'project', row: { instance: 'counter', command: 'counter-add' }, slot: projSlot },
			],
			summary,
			workspaceRead: {
				success: true,
				data: {
					rows: [
						{
							instance: 'counter',
							command: 'counter-add',
							reason: 'unit',
							acted: 0,
							asked: 2,
							confirmed: 2,
							declined: 0,
							expired: 0,
							suggested: 0,
						},
					],
					flags: [],
				},
			},
			projectRead: { success: false },
			titleOf: (id) => (id === 'counter' ? 'Counter' : id),
			el: fakeEl,
		});
		expect(asFake(wsSlot).hidden).toBe(false);
		expect(asFake(projSlot).hidden).toBe(true);
		expect(textsOf(asFake(summary))).toContain('It could not be read.');
		expect(root.adoptedStyleSheets).toHaveLength(1);

		// Re-render with success:true but no data hides previously shown slot and adopts stylesheet only once.
		renderApprovalHealth({
			root,
			rowSlots: [
				{ level: 'workspace', row: { instance: 'counter', command: 'counter-add' }, slot: wsSlot },
			],
			summary,
			workspaceRead: { success: true },
			titleOf: (id) => id,
			el: fakeEl,
		});
		expect(asFake(wsSlot).hidden).toBe(true);
		expect(asFake(wsSlot).children).toEqual([]);
		expect(textsOf(asFake(summary))).toContain('It could not be read.');
		expect(root.adoptedStyleSheets).toHaveLength(1);

		// Empty 90-day state renders empty note.
		renderApprovalHealth({
			root,
			rowSlots: [],
			summary,
			workspaceRead: { success: true, data: { rows: [], flags: [] } },
			titleOf: (id) => id,
			el: fakeEl,
		});
		expect(textsOf(asFake(summary))).toContain(
			'No agent has called a command in the last 90 days.'
		);

		// Non-policy unit reason is labelled in summary without a policy flag.
		renderApprovalHealth({
			root,
			rowSlots: [],
			summary,
			workspaceRead: {
				success: true,
				data: {
					rows: [
						{
							instance: 'counter',
							command: 'counter-add',
							reason: 'unit',
							acted: 0,
							asked: 3,
							confirmed: 3,
							declined: 0,
							expired: 0,
							suggested: 0,
						},
					],
					flags: [
						{
							code: 'APPROVES_NEARLY_ALL',
							instance: 'counter',
							command: 'counter-add',
							message: 'You approve nearly everything here. Consider letting it act',
						},
					],
				},
			},
			titleOf: (id) => (id === 'counter' ? 'Counter' : id),
			el: fakeEl,
		});
		const summaryText = textsOf(asFake(summary)).join(' ');
		expect(summaryText).toContain('(asked for unit)');
		expect(summaryText).not.toContain('Consider letting it act');
	});
});
