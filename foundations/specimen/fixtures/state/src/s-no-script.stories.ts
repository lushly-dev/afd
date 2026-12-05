import { person } from '../../../src/evidence.js';
import '../elements.js';

const meta = {
	title: 'State/s-no-script',
	tags: ['autodocs'],
	parameters: { docs: { description: { component: 'A component-state@1 fixture.' } } },
};
export default meta;
export const Default = {
	render: () => document.createElement('s-no-script'),
	play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
		const element = canvasElement.querySelector('s-no-script') as HTMLElement & { value: string };
		const button = (pick: string) =>
			element.shadowRoot?.querySelector(`[data-pick="${pick}"]`) as HTMLElement;
		await person(element, 'value', () => button('b').click());
	},
};
