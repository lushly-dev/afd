import type { VioletCheckbox } from '@lushly-dev/violet-elements/checkbox';
import type { VioletSlider } from '@lushly-dev/violet-elements/slider';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import { type PropertyId, properties } from './session.js';

const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));

function equal(label: string, actual: unknown, expected: unknown) {
	if (actual !== expected) throw new Error(`${label}: expected ${expected}, saw ${actual}`);
}

// Exercise the controls' public events in Specimen. The browser checks also send real keystrokes.
export async function checkEditor(canvas: HTMLElement, id: PropertyId) {
	function find<T extends HTMLElement = HTMLElement>(selector: string) {
		const el = canvas.querySelector<T>(selector);
		if (!el) throw new Error(`Missing ${selector}`);
		return el;
	}
	const property = properties[id];
	const { initial, step } = property;
	const slider = find<VioletSlider>('violet-slider');
	const field = find<VioletTextField>('.exact');
	const reset = () => find('.reset').click();
	const count = (key: string) => Number(find(`[data-count="${key}"]`).textContent);

	function check(value: number, requests: number, accepted: number, undo: number) {
		equal('slider', slider.value, String(value));
		equal('field', field.value, String(value));
		equal('spoken value', slider.valueText, property.format(value));
		equal('preview', find('figcaption').textContent, property.format(value));
		equal('requests', count('requests'), requests);
		equal('accepted', count('accepted'), accepted);
		equal('undo depth', count('undo'), undo);
	}
	function type(draft: string) {
		field.focus({ preventScroll: true });
		field.value = draft;
		field.dispatchEvent(new Event('input'));
	}
	const change = () => field.dispatchEvent(new Event('change'));
	const discard = () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

	await frame();
	check(initial, 0, 0, 0);
	for (const end of ['pointerup', 'pointercancel']) {
		slider.focus({ preventScroll: true });
		equal('slider focus', slider.matches(':focus-within'), true);
		const input = slider.shadowRoot?.activeElement;
		if (!input) throw new Error('Expected a focused slider control');
		const rect = input.getBoundingClientRect();
		function pointer(type: string, fraction: number) {
			return new PointerEvent(type, {
				pointerId: 1,
				pointerType: 'touch',
				bubbles: true,
				composed: true,
				clientX: rect.left + rect.width * fraction,
				clientY: rect.top + rect.height / 2,
			});
		}
		input.dispatchEvent(pointer('pointerdown', 0.2));
		canvas.ownerDocument.dispatchEvent(pointer('pointermove', 0.8));
		const last = property.min + (property.max - property.min) * 0.8;
		equal('previews', count('previews'), 2);
		check(last, 0, 0, 0);
		canvas.ownerDocument.dispatchEvent(pointer(end, end === 'pointerup' ? 0.8 : 0));
		check(last, 1, 1, 1);
		equal('no extra preview on release or interruption', count('previews'), 2);
		find('.undo').click();
		check(initial, 1, 1, 0);
		reset();
	}

	type(String(initial + step));
	change();
	slider.focus({ preventScroll: true });
	check(initial + step, 1, 1, 1);
	type(String(initial + step));
	change();
	check(initial + step, 1, 1, 1);
	for (const draft of ['', String(initial + step / 2), String(property.max + step)]) {
		type(draft);
		change();
		slider.focus({ preventScroll: true });
		equal('draft retained', field.value, draft);
		equal('error visible', field.invalid && !!field.errorText, true);
		equal('no invalid request', count('requests'), 1);
		field.focus({ preventScroll: true });
		discard();
		equal('error cleared', field.invalid, false);
		check(initial + step, 1, 1, 1);
	}

	const details = find<HTMLDetailsElement>('details');
	details.open = true;
	const reject = find<VioletCheckbox>('violet-checkbox');
	reject.checked = true;
	reject.dispatchEvent(new Event('change'));
	type(String(initial));
	change();
	check(initial + step, 2, 1, 1);
	equal('edit announced', find('[role=status]').textContent?.includes('rejected'), true);
	equal('field focus', field.matches(':focus-within'), true);
	reset();

	// Returning to the starting number can leave the field with no change event.
	type(String(initial + step));
	type(String(initial));
	slider.focus({ preventScroll: true });
	check(initial, 0, 0, 0);
	find('.fill').click();
	await frame();
	check(Number(find<VioletTextField>('.target').value), 1, 1, 1);
	find('.restore').click();
	await frame();
	check(initial, 2, 2, 2);
	details.open = false;
	reset();
	await frame();
	check(initial, 0, 0, 0);
}
