// Dana's refund as a person at the shop sees it. The words on the screen are the ones the shop's
// commands returned, and the parts are Violet Components. The design home runs this, and
// Specimen captures it (site/design/refund/bench).

const text = (value) =>
	String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

const HEADPHONES =
	'<path d="M18 68V58a42 42 0 0 1 84 0v10" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round"/><rect x="8" y="60" width="26" height="46" rx="12"/><rect x="86" y="60" width="26" height="46" rx="12"/>';

const drawing = ({ item }) => {
	const kids = item.startsWith('Kids') ? ' pair--kids' : '';
	return `\n    <svg class="pair${kids}" viewBox="0 0 120 112" aria-hidden="true">${HEADPHONES}</svg>`;
};

/**
 * What an `order-find` result looks like to a person who has to choose. `bare` leaves out the
 * drawings and the names the page finds the parts by, for showing the markup itself.
 */
export function choiceMarkup({ data, reasoning, alternatives = [] }, { bare = false } = {}) {
	const part = (name) => (bare ? '' : ` data-part="${name}"`);
	const option = (order, name, why) => `
  <violet-radio value="${text(order.id)}"${part(name)}>
    ${text(order.item)}, $${order.price}${bare ? '' : drawing(order)}
    <span slot="supporting">${why}</span>
  </violet-radio>`;
	const because = `${text(reasoning)}.`;
	const likeliest = `<b${part('confidence')}>Most likely.</b> ${bare ? because : `<span${part('reasoning')}>${because}</span>`}`;
	return `<violet-radio-group label="Which headphones?" name="order">${[
		option(data.order, 'data', likeliest),
		...alternatives.map(({ data, reason }) =>
			option(data.order, 'alternatives', `${text(reason)}.`)
		),
	].join('')}
</violet-radio-group>
<violet-button>Refund</violet-button>`;
}

export const DESK_CSS = `
	:host { display: grid; }
	.desk {
		box-sizing: border-box;
		display: grid;
		align-content: start;
		gap: 24px;
		padding: 28px;
		background: var(--violet-color-surface-page);
		color: var(--violet-color-text-primary);
		font: var(--violet-type-body-size) / var(--violet-type-body-line) var(--violet-font-family-body);
	}
	.desk p { margin: 0; }
	.from { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 12px; }
	.initials {
		grid-row: 1 / 3;
		display: grid;
		place-items: center;
		width: 44px;
		height: 44px;
		border-radius: 50%;
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		font-weight: 600;
	}
	.from b { font-weight: 600; }
	.from p { color: var(--violet-color-text-secondary); }
	.act { display: grid; justify-items: start; gap: 20px; }
	.act > * { width: 100%; }
	.act > violet-button { width: auto; }
	violet-radio-group::part(label) {
		margin-bottom: 6px;
		color: var(--violet-color-text-primary);
		font: 600 22px / 28px var(--violet-font-family-body);
	}
	violet-radio-group::part(group) { gap: 10px; }
	violet-radio {
		position: relative;
		display: block;
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-control);
	}
	violet-radio[checked] { background: var(--violet-color-surface-selected); }
	violet-radio::part(root) { box-sizing: border-box; width: 100%; padding: 10px 92px 10px 16px; }
	violet-radio::part(label) { font-weight: 500; }
	violet-radio [data-part] { display: block; }
	violet-radio b { color: var(--violet-color-accent-text); font-weight: 600; }
	.pair {
		position: absolute;
		inset-block-start: 18px;
		inset-inline-end: 20px;
		width: 52px;
		fill: currentColor;
		pointer-events: none;
	}
	.pair--kids { width: 42px; inset-inline-end: 25px; color: var(--shop-blue, currentColor); }
	.said { color: var(--violet-color-text-secondary); }
	.said:empty { display: none; }
`;

const FRAME = `
	<div class="from">
		<span class="initials" aria-hidden="true">DR</span>
		<b>Dana Reed</b>
		<p>My headphones arrived broken. Can I have a refund?</p>
	</div>
	<p class="said" role="status"></p>
	<div class="act"></div>`;

/**
 * Name each component on the screen, and draw a line round it. The page sets the names' font, as
 * `--part-font`.
 */
export const PARTS_CSS = ['violet-radio-group', 'violet-radio', 'violet-button']
	.map((tag) => `${tag}::after { content: '${tag}'; }`)
	.concat(`
	violet-radio-group, violet-radio, violet-button { position: relative; outline: 1px dashed currentColor; outline-offset: 5px; }
	violet-radio { outline-offset: 0; }
	:is(violet-radio-group, violet-radio, violet-button)::after {
		position: absolute;
		inset-block-start: -13px;
		inset-inline-end: 8px;
		z-index: 1;
		padding: 0 6px;
		border-radius: 3px;
		background: var(--violet-color-text-primary);
		color: var(--violet-color-surface-page);
		font: 500 11px / 16px var(--part-font);
		white-space: nowrap;
	}
	violet-radio-group::after { inset-block: auto -13px; }
	violet-radio-group::part(label) { margin-bottom: 16px; }
	violet-button::after { inset-inline: 100% auto; margin-inline-start: 14px; inset-block-start: 8px; }
	.act { gap: 28px; padding-block-start: 6px; }
	.from, .said { display: none; }
`)
	.join('\n');

/** Mount markup with its elements already components, so a parent finds them when it connects. */
export function put(host, markup) {
	const template = document.createElement('template');
	template.innerHTML = markup;
	host.replaceChildren(document.importNode(template.content, true));
}

/** Focus a control, and scroll no further than it takes to clear the page's header and its edges. */
export function focusOn(target) {
	target.focus({ preventScroll: true });
	target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
}

/** Draw the screen in `root` from what `order-find` returned, and return the part that changes. */
export function drawDesk(root, found) {
	root.classList.add('desk');
	root.innerHTML = FRAME;
	const act = root.querySelector('.act');
	put(act, choiceMarkup(found));
	return act;
}

/** Draw the screen as a picture of itself: the likelier pair is chosen, and nothing can be pressed. */
export function drawPicture(root, found) {
	root.inert = true;
	drawDesk(root, found).querySelector('violet-radio-group').value = found.data.order.id;
}

/**
 * The working screen. `call(command, input)` runs one of the shop's commands. `onResult` hears each
 * result once the screen shows it, starting with the search, and for a refund the item it is for.
 */
export async function openDesk(root, call, onResult = () => {}) {
	const search = { customer: 'Dana Reed', item: 'headphones' };
	const found = await call('order-find', search);

	const choose = (said = '') => {
		const act = drawDesk(root, found);
		const group = act.querySelector('violet-radio-group');
		group.addEventListener('change', () => {
			group.invalid = false;
		});
		const button = act.querySelector('violet-button');
		button.addEventListener('click', () => {
			if (group.value) refund(act, group.value);
			else {
				group.errorText = 'Choose the pair that broke.';
				group.invalid = true;
				// The words push the button down, and on a short screen out of view.
				requestAnimationFrame(() => focusOn(button));
			}
		});
		root.querySelector('.said').textContent = said;
		if (said) focusOn(act.querySelector('violet-radio'));
		onResult({ command: 'order-find', result: found });
	};

	const refund = async (act, orderId) => {
		const input = { orderId, reason: 'The headphones arrived broken' };
		const result = await call('refund-create', input);
		const { item } = [found, ...found.alternatives].find(({ data }) => data.order.id === orderId)
			.data.order;
		root.querySelector('.said').textContent = '';
		put(act, '<violet-undo-notice undo-label="Cancel the refund"></violet-undo-notice>');
		const notice = act.firstElementChild;
		notice.addEventListener('undo', async () => {
			const undone = await call(result.undoCommand, result.undoArgs);
			choose(`${undone.reasoning}.`);
		});
		// The notice announces words that change, so they are set once it is on the page.
		requestAnimationFrame(() => {
			notice.heading = `${result.reasoning}.`;
			notice.message = `${result.warnings[0].message}.`;
			// The button is under the words it goes with, so both have to be in view.
			notice.scrollIntoView({ block: 'nearest', behavior: 'instant' });
			focusOn(notice.shadowRoot.querySelector('violet-button'));
			onResult({ command: 'refund-create', result, item });
		});
	};

	choose();
}
