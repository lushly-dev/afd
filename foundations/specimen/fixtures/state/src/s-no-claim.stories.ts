import { person, script } from '../../../src/evidence.js';
import '../elements.js';

const meta = {
	title: 'State/s-no-claim',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'A component-state@1 fixture.' } } },
};
export default meta;
export const Default = {
	render: () => document.createElement('s-no-claim'),
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-no-claim') as HTMLElement & { value: string };
		const button = (pick: string) =>
			element.shadowRoot?.querySelector(`[data-pick="${pick}"]`) as HTMLElement;
		await person(element, 'value', () => button('b').click());
		await script(element, 'value', 'a');
	},
};
