/** What leaves the panel with an app, and what the shell put there itself (phase 1 specification, 4.2). */

import { describe, expect, it } from 'vitest';
import { park } from './parking.js';

/** A part holding elements by these names, as `park` reads it. */
function part(...names: string[]) {
	const children: unknown[] = names.map((localName) => ({
		localName,
		children: [],
		scrollTop: 0,
		scrollLeft: 0,
		getAttribute: () => null,
		remove() {
			children.splice(children.indexOf(this), 1);
		},
	}));
	return {
		element: { children, shadowRoot: null } as unknown as HTMLElement,
		left: () => children.map((child) => (child as { localName: string }).localName),
	};
}

describe('parking a part when its app leaves', () => {
	it('takes the app’s own views and leaves what the shell put there', () => {
		const panel = part(
			'memos-history',
			'loam-agent-log',
			'loam-copilot-panel',
			'loam-desktop-model-empty',
			'loam-empty-state'
		);
		const parked = park(panel.element, undefined);
		expect(parked?.elements.map(({ localName }) => localName)).toEqual(['memos-history']);
		expect(panel.left()).toEqual([
			'loam-agent-log',
			'loam-copilot-panel',
			'loam-desktop-model-empty',
			'loam-empty-state',
		]);
	});
});
