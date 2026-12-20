import type { VioletSlider } from '@lushly-dev/violet-elements/slider';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import { accepts, type Property } from './session.js';

interface Binding {
	property: Property;
	readonly value: number;
	setDraft: (active: boolean) => void;
	edit: (next: number) => void;
	preview: (next: number) => void;
}

// Local trial only. The caller owns the markup, preview, history and authoritative value.
// Listeners live on these controls alone and leave with the example.
export function bindEditor(slider: VioletSlider, field: VioletTextField, binding: Binding) {
	const { property } = binding;
	for (const control of [slider, field]) {
		control.min = String(property.min);
		control.max = String(property.max);
		control.step = String(property.step);
	}
	// Some accessibility trees expose only the numeric range value, even with value-text.
	slider.label = `${property.label} (${property.unit})`;
	field.label = `Exact ${property.label.toLowerCase()} (${property.unit})`;

	function display(value: number) {
		slider.value = field.value = String(value);
		slider.valueText = property.format(value);
		field.invalid = false;
		field.errorText = '';
	}

	function commit(next: number) {
		if (next !== binding.value) binding.edit(next);
		else {
			binding.setDraft(false);
			display(binding.value);
		}
	}

	slider.addEventListener('input', () => {
		const next = Number(slider.value);
		binding.setDraft(true);
		display(next);
		binding.preview(next);
	});
	slider.addEventListener('change', () => commit(Number(slider.value)));

	field.addEventListener('input', () => {
		binding.setDraft(true);
		field.invalid = false;
		field.errorText = '';
	});
	function readField() {
		const next = Number(field.value);
		if (field.value.trim() && accepts(property, next)) return next;
		field.errorText = `Enter ${property.min} to ${property.max} in steps of ${property.step}.`;
		field.invalid = true;
		return undefined;
	}
	field.addEventListener('change', () => {
		const next = readField();
		if (next !== undefined) commit(next);
	});
	// Returning to the starting text can omit change, even for a previously invalid draft.
	// Recheck on blur without submitting a second edit.
	field.addEventListener('focusout', () => {
		if (readField() === binding.value) binding.setDraft(false);
	});
	field.addEventListener('keydown', (event) => {
		if (event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		binding.setDraft(false);
		display(binding.value);
	});
	return () => display(binding.value);
}
