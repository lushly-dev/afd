/** Scope attribution labels on workspace rows when rendered beside a project view (6.3, #3578). */

import { describe, expect, it } from 'vitest';
import { type ApprovalHealthRead, renderApprovalHealth } from './autonomy-health.js';

interface FakeNode {
	children: Array<FakeNode | string>;
	hidden: boolean;
	replaceChildren(...nodes: Array<FakeNode | string>): void;
}

function fakeEl(
	_tag: string,
	attrs: Record<string, string> = {},
	...children: Array<Node | string>
): HTMLElement {
	const node: FakeNode = {
		children: children as unknown as Array<FakeNode | string>,
		hidden: 'hidden' in attrs,
		replaceChildren(...next) {
			node.children = next;
		},
	};
	return node as unknown as HTMLElement;
}

const textsOf = (element: HTMLElement): string => {
	const walk = (node: FakeNode): string[] =>
		node.children.flatMap((child) => (typeof child === 'string' ? [child] : walk(child)));
	return walk(element as unknown as FakeNode).join(' ');
};

describe('workspace approval-health scope attribution (#3578)', () => {
	it('labels workspace row metrics as "All projects:" when a project view is active and omits the prefix in workspace-only view', () => {
		const health: ApprovalHealthRead = {
			rows: [
				{
					instance: 'counter',
					command: 'counter-add',
					reason: 'policy',
					acted: 2,
					asked: 8,
					confirmed: 7,
					declined: 1,
					expired: 0,
					suggested: 0,
				},
			],
			flags: [],
		};
		const wsSlotInProject = fakeEl('div', { hidden: '' });
		const projSlot = fakeEl('div', { hidden: '' });
		renderApprovalHealth({
			rowSlots: [
				{
					level: 'workspace',
					row: { instance: 'counter', command: 'counter-add' },
					slot: wsSlotInProject,
				},
				{ level: 'project', row: { instance: 'counter', command: 'counter-add' }, slot: projSlot },
			],
			summary: fakeEl('div'),
			workspaceRead: { success: true, data: health },
			projectRead: { success: true, data: health },
			titleOf: (id) => id,
			el: fakeEl,
		});
		expect(textsOf(wsSlotInProject)).toMatch(/^All projects: /);
		expect(textsOf(projSlot)).not.toMatch(/^All projects: /);

		const wsSlotAlone = fakeEl('div', { hidden: '' });
		renderApprovalHealth({
			rowSlots: [
				{
					level: 'workspace',
					row: { instance: 'counter', command: 'counter-add' },
					slot: wsSlotAlone,
				},
			],
			summary: fakeEl('div'),
			workspaceRead: { success: true, data: health },
			titleOf: (id) => id,
			el: fakeEl,
		});
		expect(textsOf(wsSlotAlone)).not.toMatch(/^All projects: /);
	});
});
