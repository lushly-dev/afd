import { ensureScopedRegistrySupport } from "@lushly-dev/fast-element/scoped.js";
import { describe, expect, it } from "vitest";

// No define module loads here, so nothing is defined globally; the polyfill (where the browser
// lacks scoped registries) must replace the registry before any element is defined.
await ensureScopedRegistrySupport();
const { elementRegistry } = await import("./element-registry");
const { defineVioletElement } = await import("./define-element");
const { VioletOption, violetOptionDefinition, violetOptionExtensions } = await import(
  "../option/violet-option"
);
const { VioletSelect, violetSelectDefinition, violetSelectExtensions } = await import(
  "../select/violet-select"
);

/** A node as a browser or the polyfill presents it, with only the keys given. */
function node(own: object, root: object): Node {
  return { ...own, getRootNode: () => root } as unknown as Node;
}

describe("elementRegistry (#4280)", () => {
  it("prefers the element's own registry, then its root's, then the polyfill's root key", () => {
    // Stand-ins: the lookup only compares them, and a browser without scoped registries cannot
    // construct one before the polyfill loads.
    const own = {} as CustomElementRegistry;
    const root = {} as CustomElementRegistry;
    const polyfilled = {} as CustomElementRegistry;

    expect(elementRegistry(node({ customElementRegistry: own }, { registry: root }))).toBe(own);
    expect(elementRegistry(node({}, { customElementRegistry: root, registry: polyfilled }))).toBe(
      root,
    );
    // The scoped registry polyfill (where the browser lacks scoped registries) sets only `registry`.
    expect(elementRegistry(node({ customElementRegistry: null }, { registry: polyfilled }))).toBe(
      polyfilled,
    );
  });

  it("falls back to the global registry outside any scoped root", () => {
    expect(elementRegistry(node({}, {}))).toBe(customElements);
    expect(elementRegistry(document.createElement("div"))).toBe(customElements);
  });

  it("lets a select defined only in a scoped registry upgrade its options", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletElement(
      VioletOption,
      violetOptionDefinition,
      registry,
      violetOptionExtensions,
    );
    await defineVioletElement(
      VioletSelect,
      violetSelectDefinition,
      registry,
      violetSelectExtensions,
    );
    expect(customElements.get("violet-option")).toBeUndefined();
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({
      mode: "open",
      customElementRegistry: registry,
    } as ShadowRootInit);
    root.innerHTML =
      '<violet-select><violet-option value="a">Alpha</violet-option>' +
      '<violet-option value="b" selected>Beta</violet-option></violet-select>';

    const select = root.querySelector("violet-select") as InstanceType<typeof VioletSelect>;
    expect(select.value).toBe("b");
    expect(select.options.map((option) => option.constructor)).toEqual([
      registry.get("violet-option"),
      registry.get("violet-option"),
    ]);
    host.remove();
  });
});
