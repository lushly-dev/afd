import { expect } from 'storybook/test';
import { claim, person, script } from '../../../src/evidence.js';
import '../elements.js';

const meta = {
	title: 'State/s-range',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'A component-state@1 fixture.' } } },
};
export default meta;
export const Default = {
	render: () => document.createElement('s-range'),
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-range') as HTMLElement & {
			start: number;
			end: number;
		};
		const button = (name: string) =>
			element.shadowRoot?.querySelector(`[data-${name}]`) as HTMLElement;
		const shown = () => element.shadowRoot?.querySelector('output')?.textContent;
		// Moves both, and its detail names only `start`.
		await person(element, 'start', () => button('move').click());
		await person(element, 'end', () => button('end').click());
		await script(element, 'start', 1);
		await claim(element, 'state:start', 'shows-the-start', () =>
			expect(shown()).toBe(`1-${element.end}`)
		);
		await script(element, 'end', 9);
		await claim(element, 'state:end', 'shows-the-end', () => expect(shown()).toBe('1-9'));
	},
};
