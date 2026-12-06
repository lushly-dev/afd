import { expect } from 'storybook/test';
import { claim, person, script } from '../../../src/evidence.js';
import '../elements.js';

const meta = {
	title: 'State/s-commit',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'A component-state@1 fixture.' } } },
};
export default meta;
export const Default = {
	render: () => document.createElement('s-commit'),
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-commit') as HTMLElement & { value: string };
		const press = (name: string) =>
			element.shadowRoot?.querySelector(`[data-${name}]`) as HTMLElement;
		// Each edit announces on input, and the commit announces the edits since the last change.
		await person(element, 'value', () => press('type').click());
		await person(element, 'value', () => press('commit').click());
		await script(element, 'value', 'typed');
		await claim(element, 'state:value', 'shows-the-value', () =>
			expect(element.shadowRoot?.querySelector('output')?.textContent).toBe('typed')
		);
	},
};
