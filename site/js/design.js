// Agent-First Design: the design side of AFD. The screens on this page run the example shop's
// commands. They load after the page, which shows pictures and the recorded words until then.

import { createAlfred } from './alfred.js';
import './widows.js';

const alfreds = Object.fromEntries(
	[...document.querySelectorAll('[data-alfred]')].map((svg) => [
		svg.dataset.alfred,
		createAlfred(svg),
	])
);

// The expression buttons under Alfred: each plays one face.
for (const button of document.querySelectorAll('[data-express]')) {
	button.addEventListener('click', () => {
		alfreds.hero.express(button.dataset.express);
	});
}

import('./design-refund.js')
	.then(({ openRefund }) => openRefund())
	.catch((error) => console.warn('The working screens did not load. The pictures stay.', error));
