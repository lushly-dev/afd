/**
 * @fileoverview The `new-kinds` chunk (documents specification, 7; D271): the second list of New's menu, for a type with
 * several kinds or templates, loaded where New offers one. Its entry is one line with an arrow; Enter, Space, ArrowRight, a
 * click or a tap opens the list beside it, and ArrowLeft or Escape goes back to it, as APG has a submenu. Where there is no
 * room beside the first list, the second takes its place, with `Back` as its first line.
 *
 * `violet-menu` has no menu inside another, so the second is a `violet-menu` in a shadow root of its own, over its entry, as
 * New's own is over its button: neither menu finds the other's items, and what a key or a choice does in the second stays
 * there. A popover inside another's content keeps that one open.
 */

import { css, FASTElement, html } from '@lushly-dev/fast-element';
import { registerVioletIcons } from '@lushly-dev/violet-elements/icon-registry';
import { systemArrowLeftIcon } from '@lushly-dev/violet-elements/icons/system-arrow-left';
import { systemChevronRightIcon } from '@lushly-dev/violet-elements/icons/system-chevron-right';
import type { VioletMenu } from '@lushly-dev/violet-elements/menu';
import { type LoamNewMenu, type NewChoice, newMenuDefinition } from './new-menu.js';

/** A line of either list. With no `choose` it cannot be chosen, and `why` says so under its name. */
export type MakeItem = (
	text: string,
	choose?: () => void,
	icon?: string,
	why?: string
) => HTMLElement;

const styles = css`
	/* Beside its entry, whose box this fills. */
	violet-menu::part(panel) {
		position-area: inline-end span-block-end;
		position-try-fallbacks: flip-inline, flip-block, flip-inline flip-block;
		margin-block: 0;
	}
`;

/** In New's own menu: what holds an entry and its list, and the entry's arrow. */
const entryStyles = css`
	.kinds {
		position: relative;
	}
	.kinds violet-menu-item > [slot='after'] {
		--violet-icon-size: var(--violet-type-label-size);
	}
`;

export class LoamNewKinds extends FASTElement {
	get menu(): VioletMenu {
		return this.shadowRoot?.querySelector('violet-menu') as VioletMenu;
	}
}

const NAME = 'loam-new-kinds';
let defined: Promise<unknown> | undefined;
/** Before the first list with one shows: it is asked to open as soon as somebody chooses. */
export const ready = (): Promise<unknown> => {
	defined ??= Promise.resolve(
		LoamNewKinds.define({
			name: NAME,
			template: html<LoamNewKinds>`<violet-menu></violet-menu>`,
			styles: [newMenuDefinition.styles, styles],
		})
	);
	return defined;
};

/** Do something in `event`'s place: the menu it is in would choose the line and close. */
const take = (event: Event): void => {
	event.preventDefault();
	event.stopPropagation();
};

const press = (menu: VioletMenu, key: string): void =>
	void menu.handlePanelKeydown(new KeyboardEvent('keydown', { key }));

/** Focus the line `at` of an open menu, by the menu's own keys, so that its next one goes on from there. */
function focusLine(menu: VioletMenu, at: number): void {
	press(menu, 'Home');
	for (let line = 0; line < at; line++) press(menu, 'ArrowDown');
}

/** `act` for a press or the keys that choose `line`, in place of what its menu does. */
function whenChosen(line: HTMLElement, act: () => void, more = ''): void {
	line.addEventListener(
		'click',
		(event) => {
			take(event);
			act();
		},
		{ capture: true }
	);
	line.addEventListener('keydown', (event) => {
		if (!['Enter', ' ', more].includes(event.key)) return;
		take(event);
		act();
	});
}

const panelOf = (menu: VioletMenu) =>
	menu.shadowRoot?.querySelector('[role="menu"]') as HTMLElement;

/** How wide the closed `menu` would be with nothing in its way: laid out for that, and never painted. */
function widthOf(menu: VioletMenu): number {
	const { style } = panelOf(menu);
	const was = style.cssText;
	style.cssText = `${was};display:block;position-area:none`;
	const { width } = panelOf(menu).getBoundingClientRect();
	style.cssText = was;
	return width;
}

/** Whether the page reads from right to left, where the arrow that opens points the other way. */
const reversed = (at: Element): boolean => getComputedStyle(at).direction === 'rtl';

/**
 * The line of a type in `host`'s own list, with a list of `rows`, its kinds. `item` makes a line, and `lineOf` the one that
 * makes a kind, which does `chosen` first.
 */
export function withKinds(
	host: LoamNewMenu,
	rows: readonly NewChoice[],
	item: MakeItem,
	lineOf: (row: NewChoice, chosen: () => void) => HTMLElement
): HTMLElement {
	const [row] = rows as [NewChoice & { kind: 'document' }];
	const { of: name = '', ofIcon, unavailable } = row;
	const entry = item(
		name,
		unavailable ? undefined : () => {},
		rows.every(({ icon }) => icon === row.icon) ? row.icon : ofIcon,
		unavailable
	);
	entry.dataset.new = row.type;
	if (unavailable) return entry;
	const first = host.menu;
	const doc = entry.ownerDocument;
	registerVioletIcons([systemArrowLeftIcon, systemChevronRightIcon]);
	// Once: the same styles again are the same sheet.
	host.$fastController.addStyles(entryStyles);
	const arrow = doc.createElement('violet-icon');
	arrow.setAttribute('icon', 'system/chevron-right');
	arrow.setAttribute('decorative', '');
	arrow.slot = 'after';
	entry.append(arrow);
	const kinds = doc.createElement(NAME) as LoamNewKinds;
	const holder = doc.createElement('div');
	holder.className = 'kinds';
	holder.role = 'none';
	holder.append(entry, kinds);

	const says = (open: boolean) => {
		const control = entry.shadowRoot?.querySelector('[role="menuitem"]');
		control?.setAttribute('aria-haspopup', 'menu');
		control?.setAttribute('aria-expanded', String(open));
	};
	/** Each line, which closes the first list too as it is chosen. */
	const made = () => rows.map((each) => lineOf(each, () => first.hide()));
	const lines = () => [...first.querySelectorAll('violet-menu-item')];
	/** Focus goes back to the entry: a popover inside another gives none back as it closes. */
	const focusEntry = () => focusLine(first, lines().indexOf(entry as never));

	/** The second list in the first one's place, until `Back`. */
	const inPlace = () => {
		const { label } = first;
		const was = [...first.childNodes];
		const ends = new AbortController();
		const end = () => {
			ends.abort();
			first.label = label;
		};
		const back = () => {
			end();
			first.replaceChildren(...was);
			says(false);
			focusEntry();
		};
		const line = item('Back', () => {}, 'system/arrow-left');
		whenChosen(line, back);
		first.label = name;
		first.replaceChildren(line, ...made());
		const { signal } = ends;
		first.addEventListener(
			'keydown',
			(event) => {
				if (event.key !== 'Escape' && event.key !== (reversed(first) ? 'ArrowRight' : 'ArrowLeft'))
					return;
				take(event);
				back();
			},
			{ capture: true, signal }
		);
		first.addEventListener('open-change', end, { signal });
		// On the first kind: `Back` is where they came from.
		focusLine(first, 1);
	};

	let pressed = false;
	entry.addEventListener('pointerdown', () => {
		pressed = kinds.menu.open;
	});
	const open = () => {
		// The press that closed it, as a press outside it does, opens nothing.
		const closed = pressed;
		pressed = false;
		if (closed) return kinds.menu.hide();
		const { menu } = kinds;
		menu.label = name;
		menu.replaceChildren(...made());
		const panel = panelOf(first).getBoundingClientRect();
		const view = doc.documentElement.clientWidth;
		if (Math.max(panel.left, view - panel.right) < widthOf(menu)) {
			menu.replaceChildren();
			return inPlace();
		}
		menu.handleTriggerKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
	};
	whenChosen(entry, open);
	entry.addEventListener('keydown', (event) => {
		if (event.key !== (reversed(entry) ? 'ArrowLeft' : 'ArrowRight')) return;
		take(event);
		pressed = false;
		open();
	});

	kinds.addEventListener('keydown', (event) => {
		const { key } = event;
		event.stopPropagation();
		if (key === 'Escape' || key === (reversed(kinds) ? 'ArrowRight' : 'ArrowLeft')) {
			event.preventDefault();
			kinds.menu.hide();
			focusEntry();
		}
		// Tab goes on from New, as from the first list.
		if (key === 'Tab') first.hide();
	});
	kinds.addEventListener('open-change', (event) => {
		// The first list's own say whether New is open.
		event.stopPropagation();
		const { open: now } = (event as CustomEvent<{ open: boolean }>).detail;
		says(now);
	});
	requestAnimationFrame(() => says(false));
	return holder;
}
