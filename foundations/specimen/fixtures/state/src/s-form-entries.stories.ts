import { expect } from 'storybook/test';
import { claim, person, script } from '../../../src/evidence.js';
import '../elements.js';

const meta = {
	title: 'State/s-form-entries',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'A component-state@1 fixture.' } } },
};
export default meta;
export const Default = {
	render: () => {
		const form = document.createElement('form');
		form.innerHTML = '<s-form-entries name="crop"></s-form-entries>';
		return form;
	},
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-form-entries') as HTMLElement & {
			value: string;
		};
		const button = (pick: string) =>
			element.shadowRoot?.querySelector(`[data-pick="${pick}"]`) as HTMLElement;
		const shown = () => element.shadowRoot?.querySelector('output')?.textContent;
		await person(element, 'value', () => button('b').click());
		// Picking what it holds changes nothing.
		await person(element, 'value', () => button('b').click());
		await script(element, 'value', 'a');
		await claim(element, 'state:value', 'shows-the-value', () =>
			expect(shown()).toBe(element.value)
		);
	},
};
