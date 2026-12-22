/**
 * "Which headphones?", as the home page first drew it and as the design home draws it now, then the
 * pictures the design home shows until its own screens are drawn. All of them show the same
 * `order-find` result. The captures are in ../captures/.
 *
 * The first version drew how sure the command was as a bar. A bar has no words, so it was hidden
 * from the accessibility tree, and nothing was put in its place.
 */
import { refund } from '../../../data/agent-test.json';
import { drawMoment } from '../../../js/design-refund.js';
import { DESK_CSS, drawDesk, drawPicture, PARTS_CSS } from '../../../js/refund-desk.js';
import * as kit from '../../../js/vendor/refund.js';
import looks from '../looks.json';
import './first.css';

/** What `order-find` answered, as the page has it. */
const find = refund.result;

const HEADPHONES = `<svg viewBox="0 0 120 112" aria-hidden="true"><path d="M18 68V58a42 42 0 0 1 84 0v10" /><rect x="8" y="60" width="26" height="46" rx="12" /><rect x="86" y="60" width="26" height="46" rx="12" /></svg>`;

function first() {
	const [other] = find.alternatives;
	const element = document.createElement('div');
	element.className = 'first';
	element.innerHTML = `
		<p class="question" id="question">Which headphones?</p>
		<p>The longer the bar, the likelier the match.</p>
		<div class="choices" role="group" aria-labelledby="question">
			<button type="button" aria-pressed="false">
				${HEADPHONES}
				<b>${find.data.order.item}</b>
				<span>The latest, delivered on 4 March</span>
				<i style="--share: ${find.confidence}" aria-hidden="true"></i>
			</button>
			<button type="button" aria-pressed="false" class="kids">
				${HEADPHONES}
				<b>${other.label}</b>
				<span>${other.reason}</span>
				<i style="--share: ${other.confidence}" aria-hidden="true"></i>
			</button>
		</div>`;
	return element;
}

/** A screen drawn by `draw`, in one of the shop's looks. */
function screen(look, css, draw) {
	const host = document.createElement('div');
	const shadow = host.attachShadow({ mode: 'open' });
	kit.installVioletThemeSet(looks.set);
	kit.installVioletTheme(shadow);
	const root = document.createElement('div');
	kit.applyVioletThemeRoot(root, look);
	const style = document.createElement('style');
	style.textContent = DESK_CSS + css;
	shadow.append(style, root);
	draw(root, find);
	return host;
}

/** The whole screen, filling the picture. */
const picture = (look, css = '') => ({
	render: () => screen(look, `${css} .desk { min-height: 100vh; }`, drawPicture),
});

export const First = { render: first };
/** The choice, without the message above it. */
export const Now = { render: () => screen('shop', '.from { display: none; }', drawDesk) };
export const Shop = picture('shop');
export const Dark = picture('dark');
export const HighContrast = picture('high-contrast');
export const Toys = picture('toys');
export const Parts = picture('shop', `${PARTS_CSS} .desk { --part-font: monospace; }`);

/** One of the four moments below it, filling the picture. */
const moment = (name) => ({
	async render() {
		kit.installVioletThemeSet(looks.set);
		const host = document.createElement('div');
		await drawMoment(host, name, '.desk { min-height: 100vh; }');
		return host;
	},
});
export const MomentDone = moment('done');
export const MomentApprove = moment('approve');
export const MomentLate = moment('late');
export const MomentHistory = moment('history');
