// The design home's working screens. Each one runs the example shop's commands
// (packages/examples/shop) in the page and draws what they return with Violet Components, in a
// look Violet resolved. scripts/build-site-refund.mjs bundles all three.

import { DESK_CSS, drawPicture, focusOn, openDesk, PARTS_CSS, put } from './refund-desk.js';
import * as kit from './vendor/refund.js';

const LOOKS = new URL('../design/refund/looks.json', import.meta.url);
const DANA = 'Dana Reed';
const BROKEN = 'It arrived broken';

const sentence = (words) => `${words}.`;

/** A shadow root wearing one of the shop's looks, for a screen to be drawn in. */
function stage(host, look, css = '') {
	const shadow = host.attachShadow({ mode: 'open' });
	kit.installVioletTheme(shadow);
	const style = document.createElement('style');
	style.textContent = DESK_CSS + css;
	const root = document.createElement('div');
	root.className = 'desk';
	kit.applyVioletThemeRoot(root, look);
	shadow.append(style, root);
	return root;
}

/** A shop of its own, so what a visitor does on one screen leaves the others alone. */
function openShop(onApprovalNeeded) {
	const { registry, clock } = kit.createShop();
	const agent = kit.createDirectClient(registry, { actor: kit.ASSISTANT, clock, onApprovalNeeded });
	return (command, input) => agent.call(command, input);
}

// ── The main screen, and the answer it came from ────────────────────────────

const undoOf = ({ undoCommand, undoArgs }) => `${undoCommand} { "id": "${undoArgs.id}" }`;

/** What each part of a refund's answer is, and what to do with it on the screen. */
const REFUND_PARTS = [
	{
		field: 'reasoning',
		part: 'heading',
		value: ({ reasoning }) => reasoning,
		advice: 'Say what is happening, with the amount and the item.',
	},
	{
		field: 'warnings',
		part: 'message',
		value: ({ warnings }) => warnings[0].message,
		advice: 'Say what to expect before anyone has to ask.',
	},
	{
		field: 'undoCommand',
		part: 'undo-button',
		value: undoOf,
		mono: true,
		advice: 'Put the way back next to what it undoes.',
	},
];

function answerItem({ field, value, advice, mono = false }, result) {
	const item = document.createElement('li');
	const [heading, name, shown, note] = ['h4', 'code', 'span', 'p'].map((tag) =>
		document.createElement(tag)
	);
	name.textContent = field;
	shown.textContent = value(result);
	shown.classList.toggle('mono', mono);
	note.textContent = advice;
	heading.append(name, ' ', shown);
	item.append(heading, note);
	return item;
}

/** Number the parts of the screen, level with each one, to match the list beside it. */
function numberParts(window, partsOf) {
	const marks = document.createElement('div');
	marks.className = 'marks';
	marks.setAttribute('aria-hidden', 'true');
	window.after(marks);
	const place = () => {
		const { top } = window.getBoundingClientRect();
		let below = 0;
		marks.replaceChildren(
			...partsOf().flatMap((part, index) => {
				// A part that has just been put on the page has nothing in it for a frame.
				if (!part) return [];
				const mark = document.createElement('span');
				mark.textContent = index + 1;
				const box = part.getBoundingClientRect();
				// Level with the part's first line, and clear of the number above it.
				const at = Math.max(box.top - top + Math.min(box.height / 2, 22), below);
				below = at + 24;
				mark.style.top = `${at}px`;
				return mark;
			})
		);
	};
	new ResizeObserver(place).observe(window.shadowRoot.querySelector('.act'));
	return place;
}

function openMain(section) {
	const host = section.querySelector('[data-desk]');
	const [call, answer] = [section.querySelector('[data-call]'), section.querySelector('[data-answer]')];
	const search = { call: call.innerHTML, answer: answer.innerHTML };
	const root = stage(host, 'shop');

	const partsOf = () => {
		const notice = root.querySelector('violet-undo-notice');
		return notice
			? REFUND_PARTS.map(({ part }) => notice.shadowRoot.querySelector(`[part~="${part}"]`))
			: ['data', 'confidence', 'reasoning', 'alternatives'].map((name) =>
					root.querySelector(`[data-part="${name}"]`)
				);
	};
	let place;
	return openDesk(root, openShop(), ({ command, result, item }) => {
		if (command === 'order-find') {
			call.innerHTML = search.call;
			answer.innerHTML = search.answer;
		} else {
			const [name, about] = [document.createElement('b'), document.createElement('span')];
			name.textContent = command;
			about.textContent = `for ${item}`;
			call.replaceChildren(name, ' ', about);
			answer.replaceChildren(...REFUND_PARTS.map((part) => answerItem(part, result)));
		}
		place ??= numberParts(host, partsOf);
		requestAnimationFrame(place);
	});
}

// ── Four more moments ───────────────────────────────────────────────────────

const MOMENT_CSS = `
	/* At least as tall as the picture it replaces. */
	.desk { align-content: center; aspect-ratio: 560 / 300; gap: 16px; padding: 24px; }
	.act:empty { display: none; }
	.act { gap: 16px; }
	.buttons { display: flex; flex-wrap: wrap; gap: 8px; }
	.entries { display: grid; gap: 14px; margin: 0; padding: 0; list-style: none; }
	.entries li { display: grid; grid-template-columns: 7.5em minmax(0, 1fr); gap: 2px 16px; }
	.entries time { grid-row: 1 / 3; color: var(--violet-color-text-secondary); }
	.entries b { font-weight: 600; }
	.entries .failed { color: var(--violet-color-state-danger-text); }
	@media (max-width: 480px) { .entries li { grid-template-columns: minmax(0, 1fr); } }
`;

const button = (words, attributes = '') => `<violet-button ${attributes}>${words}</violet-button>`;

/** The notices here are on the page when it opens, so they are alerts that do not announce. */
const notice = (tone, title, words, action) => `<violet-alert tone="${tone}">
	<span slot="title">${title}</span>${words}
	${button(action, 'slot="actions" appearance="secondary"')}
</violet-alert>`;

const MOMENTS = {
	async done(act, finish) {
		const call = openShop();
		const result = await call('refund-create', { orderId: 'ord-1042', reason: BROKEN });
		const [{ message }] = result.warnings;
		put(
			act,
			notice('success', sentence(result.reasoning), sentence(message), 'Cancel the refund')
		);
		act.querySelector('violet-button').addEventListener('click', async () => {
			const undone = await call(result.undoCommand, result.undoArgs);
			act.replaceChildren();
			finish(sentence(undone.reasoning), undone);
		});
	},

	approve(act, finish) {
		const { promise: asked, resolve: onAsked } = Promise.withResolvers();
		let card;
		const ask = ({ summary }) =>
			new Promise((decide) => {
				put(
					act,
					`<violet-approval-card><span slot="summary">${sentence(summary)}</span>
						<div class="buttons" slot="actions">${button('Approve the refund', 'appearance="primary"')}${button('Refuse it', 'appearance="secondary"')}</div>
					</violet-approval-card>`
				);
				card = act.firstElementChild;
				const [yes, no] = act.querySelectorAll('violet-button');
				yes.addEventListener('click', () => decide(true));
				no.addEventListener('click', () => decide(false));
				onAsked();
			});
		openShop(ask)('refund-create', { orderId: 'ord-1051', reason: BROKEN }).then((result) => {
			card.state = result.success ? 'approved' : 'denied';
			finish(sentence(result.success ? result.reasoning : 'No refund was made'), result);
		});
		return asked;
	},

	async late(act, finish) {
		const call = openShop();
		const { order } = (await call('order-find', { customer: DANA, item: 'phone case' })).data;
		const input = { orderId: order.id, reason: BROKEN };
		const { error } = await call('refund-create', input);
		put(
			act,
			notice(
				'danger',
				'This order can no longer be refunded.',
				sentence(error.message),
				`Give $${order.price} in store credit`
			)
		);
		act.querySelector('violet-button').addEventListener('click', async () => {
			const credit = await call('credit-create', input);
			act.replaceChildren();
			finish(sentence(credit.reasoning), credit);
		});
	},

	async history(act) {
		const when = new Intl.DateTimeFormat('en-GB', {
			day: 'numeric',
			month: 'long',
			hour: '2-digit',
			minute: '2-digit',
			timeZone: 'UTC',
		});
		const list = document.createElement('ol');
		list.className = 'entries';
		for (const { timestamp, actor, result } of await kit.playStory()) {
			const item = document.createElement('li');
			const [time, who, words] = ['time', 'b', 'span'].map((tag) => document.createElement(tag));
			time.dateTime = timestamp;
			time.textContent = when.format(new Date(timestamp)).replace(' at ', ', ');
			who.textContent = actor.label;
			words.textContent = sentence(result.success ? result.reasoning : result.error.message);
			words.classList.toggle('failed', !result.success);
			item.append(time, who, words);
			list.append(item);
		}
		act.replaceChildren(list);
	},
};

/** The two parts of a result that tell an agent where things stand. */
function readsOf(result) {
	const { success, data, reasoning, undoCommand, error } = result;
	if (!success) return { code: error.code, message: error.message };
	if (undoCommand) return { reasoning, undoCommand: undoOf(result) };
	const fields = Object.entries(data).map(([name, value]) => `"${name}": ${JSON.stringify(value)}`);
	return { reasoning, data: `{ ${fields.join(', ')} }` };
}

function readsRow([field, value]) {
	const row = document.createElement('div');
	const [name, words] = [document.createElement('dt'), document.createElement('dd')];
	name.textContent = field;
	words.textContent = value;
	row.append(name, words);
	return row;
}

/** Draw a moment in `host` as it is before anyone answers it, for its picture. */
export async function drawMoment(host, moment, css) {
	const root = stage(host, 'shop', MOMENT_CSS + css);
	root.innerHTML = '<div class="act"></div>';
	await MOMENTS[moment](root.firstElementChild, () => {});
}

async function openMoment(article) {
	const root = stage(article.querySelector('.moment-screen'), 'shop', MOMENT_CSS);
	root.innerHTML =
		'<div class="act"></div><p class="said" role="status"></p><div class="again" hidden></div>';
	const [act, said, again] = root.children;
	// What the agent reads, beside the screen. It starts as the page has it.
	const reads = article.querySelector('.moment-reads');
	const first = [...reads.children];
	put(again, button('Start again', 'appearance="secondary"'));
	const begin = () => MOMENTS[article.dataset.moment](act, finish);
	// A button that has just been put on the page can take focus a frame later.
	const focusNext = (target) => requestAnimationFrame(() => focusOn(target));
	const finish = (words, result) => {
		said.textContent = words;
		reads.replaceChildren(...Object.entries(readsOf(result)).map(readsRow));
		again.hidden = false;
		focusNext(again.firstElementChild);
	};
	again.firstElementChild.addEventListener('click', async () => {
		said.textContent = '';
		reads.replaceChildren(...first);
		again.hidden = true;
		await begin();
		focusNext(act.querySelector('violet-button'));
	});
	await begin();
}

// ── The same screen, for the tools ──────────────────────────────────────────

/** Draw the screen where its capture was, with the capture's own description. */
function picture(host, look, found, css) {
	host.setAttribute('role', 'img');
	host.setAttribute('aria-label', host.querySelector('img').alt);
	drawPicture(stage(host, look, css), found);
}

// ── Open the page ───────────────────────────────────────────────────────────

export async function openRefund() {
	const looks = await (await fetch(LOOKS)).json();
	kit.installVioletThemeSet(looks.set);

	await openMain(document.querySelector('[data-refund]'));
	await Promise.all([...document.querySelectorAll('[data-moment]')].map(openMoment));

	const found = await openShop()('order-find', { customer: DANA, item: 'headphones' });
	for (const host of document.querySelectorAll('[data-look]')) {
		picture(host, host.dataset.look, found);
	}
	picture(document.querySelector('[data-parts]'), 'shop', found, PARTS_CSS);

	// The page says its screens work once they do.
	for (const words of document.querySelectorAll('[data-live]')) words.hidden = false;
}
