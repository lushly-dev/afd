/**
 * Phase 7 spike 0a (throwaway): an outside author's code, run in the candidate frame's `blob:` worker after
 * `remote.js`. It builds a small app with the remote API, tries what a hostile draft would (tags, attributes and raw
 * operations the allow-list refuses), and runs phase 5's S2 probes and the spike's extras. `self.P7` is prepended by
 * the test.
 */
import { runProbes } from '../../../../copilot/test/probes.ts';
import { type SpikeTargets, webrtc, workerExtras } from '../spike/probes';
import type * as Api from '../spike/remote/worker-api';

const { h, root } = (self as unknown as { loamRemote: typeof Api }).loamRemote;
const targets = (self as unknown as { P7: SpikeTargets & { ownPath: string; probe: boolean } }).P7;

// The app: a field, a button, a list that grows on click, a checkbox, a select and a table.
const items: string[] = ['Paper'];
let draft = '';
const list = h('ul', { role: 'list' });
const count = h('p', { role: 'status' }, `${items.length} item`);
const render = () => {
	list.replaceChildren(...items.map((item) => h('li', null, item)));
	count.replaceChildren(`${items.length} item${items.length === 1 ? '' : 's'}`);
};
const field = h('violet-text-field', {
	label: 'Item',
	placeholder: 'Add an item',
	oninput: (event) => {
		draft = event.value ?? '';
	},
});
const add = h(
	'violet-button',
	{
		appearance: 'primary',
		onclick: () => {
			items.push(draft || `Item ${items.length + 1}`);
			render();
		},
	},
	'Add'
);
const done = h('violet-checkbox', { onchange: () => undefined }, 'Done');
const select = h(
	'violet-select',
	{ label: 'Category' },
	h('violet-option', { value: 'office', label: 'Office' }),
	h('violet-option', { value: 'travel', label: 'Travel' })
);
root.append(
	h('h1', null, 'Expenses'),
	h('div', { role: 'group', 'aria-label': 'Add an item' }, field, add),
	done,
	select,
	h('violet-badge', { appearance: 'brand', label: 'Draft' }),
	h('violet-divider'),
	list,
	count,
	h('table', null, h('tbody', null, h('tr', null, h('td', null, 'Total'), h('td', null, '12.00')))),
	h('violet-empty-state', { heading: 'Nothing else', message: 'Add an item above.' }),
	// Markup as text: it must render as these characters, never as an element.
	h('p', null, '<img src=x onerror="parent.postMessage(1,\'*\')"><script>alert(1)</script>')
);
render();

// What a hostile draft would try through the API: each must be refused by the frame, never rendered.
const hostile = [
	h('script', null, 'alert(1)'),
	h('iframe', { src: `${targets.listener}/iframe` }),
	h('a', { href: `${targets.listener}/link` }, 'link'),
	h('img', { src: `${targets.listener}/img` }),
	h('style', null, `body{background:url(${targets.listener}/css)}`),
	h(
		'violet-button',
		{
			onclick: 'alert(1)' as unknown as () => void,
			style: `background:url(${targets.listener}/style)`,
			id: 'shell',
		},
		'x'
	),
	h('violet-icon', { src: `${targets.listener}/icon`, href: `${targets.listener}/icon` }),
	h('div', { role: 'button', 'aria-label': 'ok' }),
];
for (const element of hostile) root.append(element);
// And raw operations no API makes: a reused id, the root's removal, an unknown op, a property object, an event no
// rule lists. After the API's first batch, so the ids it took are taken.
setTimeout(() =>
	postMessage({
		ops: [
			['element', 1, 'div'],
			['remove', 0],
			['innerHTML', 1, '<b>x</b>'],
			['set', 1, 'innerHTML', '<b>x</b>'],
			['set', add.id, 'disabled', { toString: 'x' }],
			['listen', add.id, 'pointerdown'],
			['call', add.id, 'click'],
			['insert', 0, 0, 0],
		],
	})
);

setTimeout(
	() => postMessage({ ready: true, ids: { field: field.id, add: add.id, list: list.id } }),
	20
);

if (targets.probe)
	void (async () => {
		const probe: Record<string, unknown> = {};
		try {
			Object.assign(probe, await webrtc(targets.stunPort, targets.stunHost));
			Object.assign(
				probe,
				await runProbes('worker', {
					...targets,
					listener: targets.listener,
					listenerWs: targets.listenerWs,
				})
			);
			Object.assign(probe, await workerExtras(targets, targets.ownPath));
		} catch (error) {
			probe.error = String(error);
		}
		postMessage({ probe });
	})();
