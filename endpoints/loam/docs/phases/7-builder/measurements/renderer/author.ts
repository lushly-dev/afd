import { connect, h, refusals, root } from './shim';

const seen: Record<string, unknown> = {};
(self as unknown as { seen: unknown }).seen = seen;
connect(() => {
	const field = h('violet-text-field', { label: 'Name', 'data-part': 'name' }).on(
		'input',
		(d) => (seen.textField = d.value)
	);
	const area = h('violet-text-area', { label: 'Notes', 'data-part': 'notes' }).on(
		'input',
		(d) => (seen.textArea = d.value)
	);
	const box = h('violet-checkbox', { 'data-part': 'box' }, 'Agree').on(
		'change',
		(d) => (seen.checkbox = d.checked)
	);
	const sw = h('violet-switch', { 'data-part': 'switch' }, 'On').on(
		'change',
		(d) => (seen.switch = d.checked)
	);
	const select = h(
		'violet-select',
		{ label: 'Pick', 'data-part': 'select' },
		h('violet-option', { value: 'a' }, 'A'),
		h('violet-option', { value: 'b' }, 'B')
	).on('change', (d) => (seen.select = d.value));
	const button = h('violet-button', { 'data-part': 'button', appearance: 'accent' }, 'Save').on(
		'click',
		() => (seen.button = (Number(seen.button) || 0) + 1)
	);
	root.append(
		h(
			'section',
			{},
			h('violet-badge', {}, 'Draft'),
			h('violet-divider'),
			h('violet-icon', { icon: 'add' }),
			h('violet-empty-state', { heading: 'Nothing yet' }),
			field,
			area,
			box,
			sw,
			select,
			button,
			// Each of these must be refused by the renderer.
			h('script', {}, 'x'),
			h('iframe'),
			h('img'),
			h('a')
		)
	);
	button.setAttribute('onclick', 'alert(1)');
	field.setAttribute('style', 'background:url(http://127.0.0.1:1/x)');
	field.call('reportValidity').then((r) => (seen.reportValidity = r));
	setInterval(() => postMessage({ seen, refusals }), 200);
});
