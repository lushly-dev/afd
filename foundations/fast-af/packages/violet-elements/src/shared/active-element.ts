/**
 * The focused element, descending through open shadow roots, so focus can be compared with, or
 * restored to, an element that lives inside another component's shadow tree.
 */
export function deepActiveElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}
