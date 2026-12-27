/**
 * @fileoverview The pictures of a project's review (`project-review.ts`): a part's state as a mark, and every part's as a
 * ring. The words beside each say the same.
 */

import { el, numberOf } from './dom.js';
import type { PartStateV1 } from './project-review-words.js';

const SVG = 'http://www.w3.org/2000/svg';
export function svg(
	tag: string,
	attributes: Record<string, string>,
	...children: Node[]
): SVGElement {
	const element = document.createElementNS(SVG, tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	element.append(...children);
	return element;
}

/** A part's state as a mark beside its name; the words at the end of its row say it. */
const MARKS: Record<PartStateV1, string | null> = {
	ready: 'm5.8 9.3 2.2 2.2 4.2-4.7',
	waiting: 'M9 5.2v4.6M9 12.7v.1',
	begun: 'M9 5.5a3.5 3.5 0 0 1 0 7',
	none: null,
};
export const markOf = (state: PartStateV1): SVGElement =>
	svg(
		'svg',
		{ class: `mark ${state}`, viewBox: '0 0 18 18', 'aria-hidden': 'true' },
		svg('circle', { cx: '9', cy: '9', r: '7' }),
		...(MARKS[state] === null ? [] : [svg('path', { d: MARKS[state] as string })])
	);

/** An arc for each part, in their order. The sentence beside it says the same, so it is a picture alone. */
export function ringOf(states: readonly PartStateV1[], ready: number): HTMLElement {
	const length = 2 * Math.PI * 33;
	const each = length / states.length;
	const gap = states.length > 1 ? 5 : 0;
	return el(
		'div',
		{ role: 'img', 'aria-label': `${numberOf(ready)} of ${numberOf(states.length)} ready` },
		svg(
			'svg',
			{ viewBox: '0 0 80 80', 'aria-hidden': 'true' },
			...states.map((state, at) =>
				svg('circle', {
					class: state,
					cx: '40',
					cy: '40',
					r: '33',
					'stroke-dasharray': `${each - gap} ${length}`,
					'stroke-dashoffset': String(-at * each - gap / 2),
				})
			)
		),
		el('span', { 'aria-hidden': 'true' }, `${numberOf(ready)}/${numberOf(states.length)}`)
	);
}
