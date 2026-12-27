/**
 * @fileoverview Keyboard focus inside a modal: the tabbable elements of a subtree through open
 * shadow roots and slots, in tree order, and wrapping Tab at either end. Chromium lets Tab leave a
 * modal `<dialog>` for the browser's own interface, so a drawer traps it itself (E5).
 */

const TABBABLE =
	'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]';

function visible(element: HTMLElement): boolean {
	// Not by its boxes: what a closed `<details>` holds has them too.
	return element.checkVisibility({ checkVisibilityCSS: true });
}

/** The tabbable elements under `root`, in tree order, entering open shadow roots and slots. */
export function tabbables(root: Node): HTMLElement[] {
	const found: HTMLElement[] = [];
	const visit = (node: Node) => {
		if (node instanceof HTMLElement) {
			if (node.hidden || node.inert) return;
			if (node.matches(TABBABLE) && node.tabIndex >= 0 && visible(node)) found.push(node);
			if (node instanceof HTMLSlotElement) {
				for (const assigned of node.assignedElements({ flatten: true })) visit(assigned);
				return;
			}
			if (node.shadowRoot) {
				for (const child of node.shadowRoot.children) visit(child);
				return;
			}
		}
		for (const child of node.childNodes) visit(child);
	};
	visit(root);
	return found;
}

/** The focused element, through open shadow roots. */
function active(doc: Document): Element | null {
	let element = doc.activeElement;
	while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
	return element;
}

/** Map `node` up through open shadow hosts until it belongs to `targetRoot`, or null if disconnected. */
function inRoot(node: Node, targetRoot: Node): Node | null {
	let current: Node | null = node;
	while (current) {
		const root = current.getRootNode();
		if (root === targetRoot) return current;
		current = root instanceof ShadowRoot ? root.host : null;
	}
	return null;
}

/** Keep Tab and Shift+Tab inside `container`, wrapping at either end. */
export function trapTab(event: KeyboardEvent, container: Node): void {
	if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
	const list = tabbables(container);
	const first = list[0];
	const last = list.at(-1);
	if (!first || !last) {
		event.preventDefault();
		return;
	}
	const current = active(container.ownerDocument ?? document);
	if (current && !list.includes(current as HTMLElement)) {
		const containerRoot = container.getRootNode();
		const anchor = inRoot(current, containerRoot);
		if (anchor && container.contains(anchor)) {
			if (event.shiftKey) {
				let prev: HTMLElement | undefined;
				for (const item of list) {
					const mapped = inRoot(item, containerRoot);
					if (
						mapped &&
						(anchor.compareDocumentPosition(mapped) & Node.DOCUMENT_POSITION_PRECEDING) !== 0
					) {
						prev = item;
					}
				}
				event.preventDefault();
				(prev ?? last).focus();
				return;
			}
			const next = list.find((item) => {
				const mapped = inRoot(item, containerRoot);
				return (
					mapped !== null &&
					(anchor.compareDocumentPosition(mapped) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
				);
			});
			event.preventDefault();
			(next ?? first).focus();
			return;
		}
	}
	if (event.shiftKey && (current === first || !list.includes(current as HTMLElement))) {
		event.preventDefault();
		last.focus();
	} else if (!event.shiftKey && (current === last || !list.includes(current as HTMLElement))) {
		event.preventDefault();
		first.focus();
	}
}

/**
 * Focus a part's host for F6. A shadow host with a negative `tabindex` takes its whole shadow
 * tree out of the Tab order, so the part has one only while it holds focus itself: Tab, or focus
 * moving anywhere, removes it, and Tab then continues into the part.
 */
export function focusPart(element: HTMLElement): void {
	element.setAttribute('tabindex', '-1');
	const clear = (event: Event) => {
		if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'Tab') return;
		element.removeAttribute('tabindex');
		element.removeEventListener('keydown', clear);
		element.removeEventListener('blur', clear);
	};
	element.addEventListener('keydown', clear);
	element.addEventListener('blur', clear);
	element.focus();
	if (element.ownerDocument && active(element.ownerDocument) !== element) clear(new Event('blur'));
}
