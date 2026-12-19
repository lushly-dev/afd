type WithRegistry = {
  customElementRegistry?: CustomElementRegistry | null;
  registry?: CustomElementRegistry | null;
};

/**
 * The registry that creates and upgrades `node`'s custom elements: the element's own where the
 * browser exposes it, else its root's (`customElementRegistry`, or the scoped registry polyfill's
 * `registry`), else the global one (#4280).
 *
 * @remarks
 * An element defined into a scoped registry sits in a shadow root given that registry, and so do
 * the light-DOM children it upgrades early (#1172); upgrading them through `customElements` would
 * use the global class, or do nothing when the global registry lacks the tag.
 */
export function elementRegistry(node: Node): CustomElementRegistry {
  const root = node.getRootNode() as WithRegistry;
  return (
    (node as WithRegistry).customElementRegistry ??
    root.customElementRegistry ??
    root.registry ??
    customElements
  );
}
