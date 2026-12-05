import { expect } from 'storybook/test';
import { claim, person, script } from '../../../src/evidence.js';
import '../elements.js';

const meta = {
	title: 'State/s-overlay-echo-unchanged',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'A component-state@1 fixture.' } } },
};
export default meta;
export const Default = {
	render: () => document.createElement('s-overlay-echo-unchanged'),
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-overlay-echo-unchanged') as HTMLElement & {
			open: boolean;
		};
		const panel = () => element.shadowRoot?.querySelector('section') as HTMLElement;
		const toggle = element.shadowRoot?.querySelector('[data-toggle]') as HTMLElement;
		await person(element, 'open', () => toggle.click());
		await script(element, 'open', false);
		await claim(element, 'state:open', 'panel-hidden', () => expect(panel().hidden).toBe(true));
		// A write that changes nothing.
		await script(element, 'open', false);
	},
};
