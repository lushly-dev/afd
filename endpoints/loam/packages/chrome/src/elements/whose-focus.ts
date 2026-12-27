/**
 * @fileoverview Whose focus is: what closes a menu, or ends a wait, moves focus only if it is still there or was lost to
 * the page, never from where the person has put it since (#5789, #6078).
 */

/** The deepest focused element, through shadow roots, or null on the page itself. */
export function deepFocus(document: Document): HTMLElement | null {
	let active = document.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	return active === document.body ? null : (active as HTMLElement | null);
}

/** Whether focus is `menu`'s to give back as it closes: still inside it, or lost to the page. */
export function holdsFocus(menu: HTMLElement): boolean {
	const focus = deepFocus(menu.ownerDocument);
	return !focus || menu.contains(focus);
}
