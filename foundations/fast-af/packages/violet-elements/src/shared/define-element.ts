import {
  type Constructable,
  FASTElementDefinition,
  type FASTElementExtension,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";

/** A class's definition, and a scoped registry's own map of them, in one map: their keys never meet. */
const definitions = new WeakMap<object, unknown>();

/**
 * Defines a Violet element in `registry`, composing its FAST definition once per class and
 * registry.
 *
 * @remarks
 * In the global registry the class itself is defined, once: `FASTElement.define` would compose a
 * new definition on every call and, for a class it has defined before, a subclass.
 *
 * In a scoped registry the element is defined as a subclass of the class whose shadow root is
 * given that registry (`shadowOptions.registry`, FAST's `customElementRegistry`), so the elements
 * its template creates come from the same registry and a component defined only there renders
 * (#2437). Every Violet element has a shadow root. The subclass is composed once per class and
 * registry, and calls under way at once share it; `instanceof` the class still holds. Nothing is
 * defined when the registry already holds the tag from elsewhere, whatever class holds it.
 *
 * FAST's type registry holds every composed definition strongly, and a scoped definition holds its
 * registry, so a registry given here stays in memory for the life of the page: define into a
 * registry per application, not per mount.
 *
 * Loam's kit loader defines the class itself, through its definition, in an app's registry, and
 * so keeps its children on the global registry; it does not call this function.
 *
 * @param type - The element class.
 * @param partial - Its name, template, styles and shadow options.
 * @param registry - The registry to define it in.
 * @param extensions - FAST extensions applied once per registry before the element is defined.
 */
export async function defineVioletElement<TType extends Constructable<HTMLElement>>(
  type: TType,
  partial: PartialFASTElementDefinition<TType>,
  registry: CustomElementRegistry = customElements,
  extensions?: FASTElementExtension[],
): Promise<void> {
  let cache = definitions;
  if (registry !== customElements) {
    cache = (definitions.get(registry) as typeof definitions | undefined) ?? new WeakMap();
    definitions.set(registry, cache);
    if (!cache.has(type) && registry.get(partial.name)) {
      return;
    }
    partial = { ...partial, registry, shadowOptions: { ...partial.shadowOptions, registry } };
  }
  let definition = cache.get(type) as Promise<FASTElementDefinition> | undefined;
  if (!definition) {
    definition = FASTElementDefinition.compose(
      cache === definitions
        ? type
        : (class extends (type as Constructable<HTMLElement>) {} as TType),
      partial,
    );
    cache.set(type, definition);
  }
  (await definition).define(registry, extensions);
}
