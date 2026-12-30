/**
 * @fileoverview One control per field of `renderForm`'s model, by property, so nothing a schema says
 * reaches markup. Each control carries its label, its help and its error, which its own shadow root ties
 * to the input. Supports primitives, enums, nested objects (up to depth 3), arrays with add/remove/reorder
 * rows, `oneOf`/`anyOf` branch selectors, and JSON fields.
 */

import { Observable } from '@lushly-dev/fast-element';
import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/checkbox/define';
import '@lushly-dev/violet-elements/option/define';
import '@lushly-dev/violet-elements/select/define';
import '@lushly-dev/violet-elements/text-area/define';
import '@lushly-dev/violet-elements/text-field/define';
import type { VioletButton } from '@lushly-dev/violet-elements/button';
import type { VioletCheckbox } from '@lushly-dev/violet-elements/checkbox';
import type { VioletOption } from '@lushly-dev/violet-elements/option';
import type { VioletSelect } from '@lushly-dev/violet-elements/select';
import type { VioletTextArea } from '@lushly-dev/violet-elements/text-area';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import {
	errorOf,
	type FormBranch,
	type FormField,
	type FormObjectValue,
	type FormRules,
	type FormUnionValue,
	type FormValue,
} from './form.js';
import { defaultValueFor, keepLoaded } from './form-rich.js';

export interface FieldView {
	readonly field: FormField;
	readonly element: HTMLElement;
	/** What `readForm` takes for this field. */
	read(): FormValue;
	/** Populate the control from a form value (used by "Load into form" and JSON->Form). */
	write(value: FormValue): void;
	/** Single-field error setter. */
	showError(message: string | null): void;
	/** Recursive error setter across nested fields; returns the first focusable invalid element. */
	showErrors(errors: Readonly<Record<string, string>>, path: string): HTMLElement | null;
	/** Whether this view or any nested child currently displays an error. */
	hasError(): boolean;
	/** Move focus to this field's primary control. */
	focus(): void;
	/** Once its element has rendered. */
	connected?(): void;
}

const requiredMark = (field: FormField): string =>
	field.required ? `${field.label} (required)` : field.label;

const notifyEdit = (element: HTMLElement): void => {
	element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
};

function makeButton(label: string, ariaLabel: string, className: string): VioletButton {
	const button = document.createElement('violet-button') as VioletButton;
	button.className = className;
	button.appearance = 'secondary';
	button.ariaLabel = ariaLabel;
	button.textContent = label;
	return button;
}

function checkboxView(field: FormField): FieldView {
	const element = document.createElement('violet-checkbox') as VioletCheckbox;
	element.checked = field.checked === true;
	element.append(field.label);
	const help = document.createElement('span');
	help.slot = 'supporting';
	help.textContent = field.help;
	element.append(help);
	// Optional, it is sent only once it has changed; required, it is always sent, so nothing needs marking.
	let touched = field.required;
	const showError = (message: string | null) => {
		element.invalid = message !== null;
		element.errorText = message === null ? '' : `Error: ${message}`;
	};
	element.addEventListener('change', () => {
		touched = true;
		showError(null);
	});
	return {
		field,
		element,
		read: () => (touched ? element.checked : undefined),
		write(value) {
			if (typeof value === 'boolean') {
				touched = true;
				element.checked = value;
			} else {
				touched = field.required;
				element.checked = field.checked === true;
			}
			showError(null);
		},
		showError,
		showErrors(errors, path) {
			const msg = errorOf(errors, path);
			showError(msg);
			return msg ? element : null;
		},
		hasError: () => element.invalid === true,
		focus: () => element.focus(),
	};
}

function selectView(field: FormField): FieldView {
	const element = document.createElement('violet-select') as VioletSelect;
	element.label = requiredMark(field);
	element.supportingText = field.help;
	element.required = field.required;
	const options = field.options ?? [];
	for (const { value, label } of options) {
		const option = document.createElement('violet-option') as VioletOption;
		option.value = value;
		option.textContent = label;
		element.append(option);
	}
	if (typeof field.initial === 'string' && options.some(({ value }) => value === field.initial)) {
		element.value = field.initial;
	}
	const showError = (message: string | null) => {
		element.invalid = message !== null;
		element.errorText = message === null ? '' : `Error: ${message}`;
	};
	element.addEventListener('change', () => showError(null));
	return {
		field,
		element,
		read: () => element.value,
		write(value) {
			const next = typeof value === 'string' ? value : field.initial;
			// A value it does not offer shows as no choice, which a required field refuses, never as another value.
			element.value = typeof next === 'string' && options.some((o) => o.value === next) ? next : '';
			showError(null);
		},
		showError,
		showErrors(errors, path) {
			const msg = errorOf(errors, path);
			showError(msg);
			return msg ? element : null;
		},
		hasError: () => element.invalid === true,
		focus: () => element.focus(),
		// Mark the row the keyboard is on, which the option's own fill barely shows (as `loam-list`).
		connected() {
			const sync = () => {
				for (const option of element.options) {
					option.toggleAttribute('data-active', option.active);
				}
			};
			Observable.getNotifier(element).subscribe({ handleChange: sync }, 'activeValue');
			sync();
		},
	};
}

function textView(field: FormField): FieldView {
	const multiline =
		field.control === 'text-area' || field.control === 'lines' || field.control === 'json';
	const element = document.createElement(multiline ? 'violet-text-area' : 'violet-text-field') as
		| VioletTextField
		| VioletTextArea;
	element.label = requiredMark(field);
	element.supportingText = field.help;
	element.required = field.required;
	element.value = typeof field.initial === 'string' ? field.initial : '';
	if (!multiline) applyTextRules(element as VioletTextField, field.control, field.rules);
	const showError = (message: string | null) => {
		element.invalid = message !== null;
		element.errorText = message === null ? '' : `Error: ${message}`;
	};
	// An error stays only until the person changes what it is about.
	element.addEventListener('input', () => {
		if (element.invalid) showError(null);
	});
	return {
		field,
		element,
		read: () => element.value,
		write(value) {
			element.value = typeof value === 'string' ? value : '';
			showError(null);
		},
		showError,
		showErrors(errors, path) {
			const msg = errorOf(errors, path);
			showError(msg);
			return msg ? element : null;
		},
		hasError: () => element.invalid === true,
		focus: () => element.focus(),
	};
}

function objectView(field: FormField): FieldView {
	const fieldset = document.createElement('fieldset');
	fieldset.className = 'structured-group nested-object';
	const legend = document.createElement('legend');
	legend.textContent = requiredMark(field);
	fieldset.append(legend);
	if (field.help) {
		const help = document.createElement('p');
		help.className = 'secondary field-help';
		help.textContent = field.help;
		fieldset.append(help);
	}
	const container = document.createElement('div');
	container.className = 'nested-fields';
	const children = (field.fields ?? []).map((child) => fieldView(child));
	container.append(...children.map((view) => view.element));
	fieldset.append(container);
	const errorEl = document.createElement('p');
	errorEl.className = 'field-error';
	errorEl.hidden = true;
	fieldset.append(errorEl);

	const showError = (message: string | null) => {
		errorEl.textContent = message === null ? '' : `Error: ${message}`;
		errorEl.hidden = message === null;
	};
	let written: FormValue;

	return {
		field,
		element: fieldset,
		read: () =>
			keepLoaded(
				field,
				written,
				Object.fromEntries(children.map((child) => [child.field.name, child.read()]))
			),
		write(value) {
			written = value;
			const record =
				typeof value === 'object' && value !== null && !Array.isArray(value)
					? (value as FormObjectValue)
					: {};
			for (const child of children) {
				child.write(
					Object.hasOwn(record, child.field.name)
						? record[child.field.name]
						: defaultValueFor(child.field)
				);
			}
			showError(null);
		},
		showError,
		showErrors(errors, path) {
			const own = errorOf(errors, path);
			showError(own);
			let first: HTMLElement | null = null;
			for (const child of children) {
				const bad = child.showErrors(errors, `${path}.${child.field.name}`);
				if (!first && bad) first = bad;
			}
			return first ?? (own ? (children[0]?.element ?? fieldset) : null);
		},
		hasError: () => !errorEl.hidden || children.some((child) => child.hasError()),
		focus: () => (children[0] ? children[0].focus() : fieldset.focus()),
		connected() {
			for (const child of children) child.connected?.();
		},
	};
}

function arrayView(field: FormField): FieldView {
	const itemSchema = field.itemField as FormField;
	const fieldset = document.createElement('fieldset');
	fieldset.className = 'structured-group array-field';
	const legend = document.createElement('legend');
	legend.textContent = requiredMark(field);
	fieldset.append(legend);
	if (field.help) {
		const help = document.createElement('p');
		help.className = 'secondary field-help';
		help.textContent = field.help;
		fieldset.append(help);
	}
	const rowsEl = document.createElement('div');
	rowsEl.className = 'array-rows';
	fieldset.append(rowsEl);

	const actionsEl = document.createElement('div');
	actionsEl.className = 'array-actions';
	const addButton = makeButton('Add item', `Add item to ${field.label}`, 'array-add');
	actionsEl.append(addButton);
	fieldset.append(actionsEl);

	const errorEl = document.createElement('p');
	errorEl.className = 'field-error';
	errorEl.hidden = true;
	fieldset.append(errorEl);

	const statusEl = document.createElement('p');
	statusEl.className = 'sr-only array-status';
	statusEl.setAttribute('role', 'status');
	fieldset.append(statusEl);

	interface RowItem {
		view: FieldView;
		wrapper: HTMLDivElement;
		up: VioletButton;
		down: VioletButton;
		remove: VioletButton;
	}

	const rows: RowItem[] = [];
	// Keep the loaded mark on an explicit [], distinct from an untouched list.
	let empty: readonly FormValue[] = [];
	let isConnected = false;

	const announce = (message: string) => {
		statusEl.textContent = '';
		queueMicrotask(() => {
			statusEl.textContent = message;
		});
	};

	const showError = (message: string | null) => {
		errorEl.textContent = message === null ? '' : `Error: ${message}`;
		errorEl.hidden = message === null;
	};

	const syncRows = () => {
		rowsEl.replaceChildren(...rows.map((row) => row.wrapper));
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i] as RowItem;
			const num = i + 1;
			row.up.disabled = i === 0;
			row.down.disabled = i === rows.length - 1;
			row.up.ariaLabel = `Move up ${field.label} item ${num}`;
			row.down.ariaLabel = `Move down ${field.label} item ${num}`;
			row.remove.ariaLabel = `Remove ${field.label} item ${num}`;
		}
		if (field.rules.maxItems !== undefined) {
			addButton.disabled = rows.length >= field.rules.maxItems;
		}
	};

	const addRow = (initialValue?: FormValue, focusNew = false) => {
		const view = fieldView(itemSchema);
		if (initialValue !== undefined) view.write(initialValue);
		const wrapper = document.createElement('div');
		wrapper.className = 'array-row';
		const content = document.createElement('div');
		content.className = 'array-row-field';
		content.append(view.element);
		const controls = document.createElement('div');
		controls.className = 'array-row-controls';
		const up = makeButton('Move up', `Move up ${field.label} item`, 'row-up');
		const down = makeButton('Move down', `Move down ${field.label} item`, 'row-down');
		const remove = makeButton('Remove', `Remove ${field.label} item`, 'row-remove');
		controls.append(up, down, remove);
		wrapper.append(content, controls);

		const entry: RowItem = { view, wrapper, up, down, remove };
		up.addEventListener('click', () => {
			const idx = rows.indexOf(entry);
			if (idx <= 0) return;
			rows.splice(idx, 1);
			rows.splice(idx - 1, 0, entry);
			syncRows();
			showError(null);
			notifyEdit(fieldset);
			(entry.up.disabled ? entry.down : entry.up).focus();
			announce(`Moved ${field.label} item ${idx + 1} to position ${idx}.`);
		});
		down.addEventListener('click', () => {
			const idx = rows.indexOf(entry);
			if (idx < 0 || idx >= rows.length - 1) return;
			rows.splice(idx, 1);
			rows.splice(idx + 1, 0, entry);
			syncRows();
			showError(null);
			notifyEdit(fieldset);
			(entry.down.disabled ? entry.up : entry.down).focus();
			announce(`Moved ${field.label} item ${idx + 1} to position ${idx + 2}.`);
		});
		remove.addEventListener('click', () => {
			const idx = rows.indexOf(entry);
			if (idx < 0) return;
			rows.splice(idx, 1);
			syncRows();
			showError(null);
			notifyEdit(fieldset);
			const nextFocus = rows[idx]?.remove ?? rows[idx - 1]?.remove ?? addButton;
			nextFocus.focus();
			announce(
				`Removed ${field.label} item ${idx + 1}. ${rows.length} ${rows.length === 1 ? 'item' : 'items'} remaining.`
			);
		});
		rows.push(entry);
		syncRows();
		if (isConnected) view.connected?.();
		if (focusNew) view.focus();
	};

	addButton.addEventListener('click', () => {
		addRow(defaultValueFor(itemSchema), true);
		showError(null);
		notifyEdit(fieldset);
	});

	if (Array.isArray(field.initial)) {
		for (const item of field.initial) addRow(item, false);
	}
	// With no rows `addRow` never ran, and a list of `maxItems: 0` is already full.
	if (rows.length === 0) syncRows();

	return {
		field,
		element: fieldset,
		read: () => (rows.length ? rows.map((row) => row.view.read()) : empty),
		write(value) {
			rows.length = 0;
			empty = Array.isArray(value) && !value.length ? value : [];
			if (Array.isArray(value)) {
				for (const item of value) addRow(item, false);
			}
			if (rows.length === 0) syncRows();
			showError(null);
		},
		showError,
		showErrors(errors, path) {
			const own = errorOf(errors, path);
			showError(own);
			let first: HTMLElement | null = null;
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i] as RowItem;
				const bad = row.view.showErrors(errors, `${path}[${i}]`);
				if (!first && bad) first = bad;
			}
			return first ?? (own ? addButton : null);
		},
		hasError: () => !errorEl.hidden || rows.some((row) => row.view.hasError()),
		focus: () => (rows[0] ? rows[0].view.focus() : addButton.focus()),
		connected() {
			isConnected = true;
			for (const row of rows) row.view.connected?.();
		},
	};
}

function unionView(field: FormField): FieldView {
	const branches = field.branches ?? [];
	const fieldset = document.createElement('fieldset');
	fieldset.className = 'structured-group union-field';
	const legend = document.createElement('legend');
	legend.textContent = requiredMark(field);
	fieldset.append(legend);
	if (field.help) {
		const help = document.createElement('p');
		help.className = 'secondary field-help';
		help.textContent = field.help;
		fieldset.append(help);
	}

	const select = document.createElement('violet-select') as VioletSelect;
	select.className = 'union-select';
	select.label = `${field.label} variant`;
	select.required = field.required;
	if (!field.required) {
		const noneOpt = document.createElement('violet-option') as VioletOption;
		noneOpt.value = '-1';
		noneOpt.textContent = 'None';
		select.append(noneOpt);
	}
	for (let i = 0; i < branches.length; i++) {
		const branch = branches[i] as FormBranch;
		const opt = document.createElement('violet-option') as VioletOption;
		opt.value = String(i);
		opt.textContent = branch.label;
		select.append(opt);
	}
	fieldset.append(select);

	const branchContainer = document.createElement('div');
	branchContainer.className = 'union-branch';
	fieldset.append(branchContainer);

	const errorEl = document.createElement('p');
	errorEl.className = 'field-error';
	errorEl.hidden = true;
	fieldset.append(errorEl);

	let activeIndex = field.required ? 0 : -1;
	let activeView: FieldView | null = null;
	let isConnected = false;

	const showError = (message: string | null) => {
		errorEl.textContent = message === null ? '' : `Error: ${message}`;
		errorEl.hidden = message === null;
	};

	const mountBranch = (index: number, value?: FormValue) => {
		activeIndex = index;
		select.value = String(index);
		const branch = index >= 0 ? branches[index] : undefined;
		if (!branch) {
			activeView = null;
			branchContainer.replaceChildren();
			branchContainer.hidden = true;
			return;
		}
		const view = fieldView(branch.field);
		if (value !== undefined) view.write(value);
		activeView = view;
		branchContainer.replaceChildren(view.element);
		branchContainer.hidden = false;
		if (isConnected) view.connected?.();
	};

	const initialUnion =
		typeof field.initial === 'object' &&
		field.initial !== null &&
		!Array.isArray(field.initial) &&
		typeof (field.initial as { branch?: unknown }).branch === 'number'
			? (field.initial as FormUnionValue)
			: { branch: field.required ? 0 : -1, value: undefined };
	mountBranch(initialUnion.branch, initialUnion.value);

	select.addEventListener('change', () => {
		const next = Number.parseInt(select.value, 10);
		mountBranch(Number.isNaN(next) ? -1 : next);
		showError(null);
		notifyEdit(fieldset);
	});

	return {
		field,
		element: fieldset,
		read: () => ({ branch: activeIndex, value: activeView ? activeView.read() : undefined }),
		write(value) {
			if (
				typeof value === 'object' &&
				value !== null &&
				!Array.isArray(value) &&
				typeof (value as { branch?: unknown }).branch === 'number'
			) {
				const u = value as FormUnionValue;
				mountBranch(u.branch, u.value);
			} else {
				mountBranch(field.required ? 0 : -1);
			}
			showError(null);
		},
		showError,
		showErrors(errors, path) {
			const own = errorOf(errors, path);
			if (activeView) {
				const bad = activeView.showErrors(errors, path);
				showError(bad ? null : own);
				return bad ?? (own ? select : null);
			}
			showError(own);
			return own ? select : null;
		},
		hasError: () => !errorEl.hidden || (activeView?.hasError() ?? false),
		focus: () => select.focus(),
		connected() {
			isConnected = true;
			const sync = () => {
				for (const option of select.options) {
					option.toggleAttribute('data-active', option.active);
				}
			};
			Observable.getNotifier(select).subscribe({ handleChange: sync }, 'activeValue');
			sync();
			activeView?.connected?.();
		},
	};
}

/**
 * Text, with a numeric keyboard where a minus is not needed, and never `type="number"`. That field reports
 * text it cannot read yet as empty, and the element's value binding then clears it: typing -2 leaves 2, and
 * 1e3 leaves 3, which would be sent.
 */
function applyTextRules(
	element: VioletTextField,
	control: FormField['control'],
	rules: FormRules
): void {
	if (control !== 'number') return;
	element.inputMode = (rules.minimum ?? -1) >= 0 ? 'decimal' : 'text';
}

export function fieldView(field: FormField): FieldView {
	if (field.control === 'checkbox') return checkboxView(field);
	if (field.control === 'select') return selectView(field);
	if (field.control === 'object') return objectView(field);
	if (field.control === 'array') return arrayView(field);
	if (field.control === 'union') return unionView(field);
	return textView(field);
}
