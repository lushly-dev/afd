import { expect } from 'storybook/test';
import { claim, script } from '../../../src/evidence.js';
import '../elements.js';

const meta = {
	title: 'State/s-no-person',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'A component-state@1 fixture.' } } },
};
export default meta;
export const Default = {
	render: () => document.createElement('s-no-person'),
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-no-person') as HTMLElement & { value: string };
		const shown = () => element.shadowRoot?.querySelector('output')?.textContent;
		await script(element, 'value', 'b');
		await claim(element, 'state:value', 'shows-the-value', () =>
			expect(shown()).toBe(element.value)
		);
	},
};
