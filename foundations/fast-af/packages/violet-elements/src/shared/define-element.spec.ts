import { FASTElement, fastElementRegistry, html } from "@lushly-dev/fast-element";
import { ensureScopedRegistrySupport } from "@lushly-dev/fast-element/scoped.js";
import { describe, expect, it } from "vitest";

// The polyfill (Firefox) must replace the registry before any element is defined, so the define
// modules load after it.
await ensureScopedRegistrySupport();
const { VioletButton } = await import("../button/violet-button");
const { defineVioletButton } = await import("../button/violet-button.define");
const { VioletOption } = await import("../option/violet-option");
const { VioletSelect } = await import("../select/violet-select");
const { defineVioletSelect } = await import("../select/violet-select.define");
const { defineVioletElement } = await import("./define-element");

type Observed = { observedAttributes: string[] };

/** Native registries read `customElementRegistry`; the polyfill (WebKit, Firefox) reads `registry`. */
function scopedShadow(registry: CustomElementRegistry): ShadowRootInit {
  return { mode: "open", customElementRegistry: registry, registry } as ShadowRootInit;
}

describe("define modules (#1785)", () => {
  it("register their element globally when imported, with the class itself", () => {
    expect(customElements.get("violet-button")).toBe(VioletButton);
    expect(customElements.get("violet-select")).toBe(VioletSelect);
    // violet-select's define module defines the option it reads first.
    expect(customElements.get("violet-option")).toBe(VioletOption);
  });

  it("define a subclass of the class in a scoped registry, once per registry (#2437)", async () => {
    const first = new CustomElementRegistry();
    const second = new CustomElementRegistry();
    await defineVioletButton(first);
    await defineVioletButton(second);

    const scoped = first.get("violet-button");
    expect(scoped).toBeDefined();
    expect(scoped).not.toBe(VioletButton);
    expect(scoped?.prototype).toBeInstanceOf(VioletButton);
    expect(second.get("violet-button")).not.toBe(scoped);
    expect(customElements.get("violet-button")).toBe(VioletButton);
  });

  it("share one scoped definition between define calls under way at once (#2437)", async () => {
    const registry = new CustomElementRegistry();
    await Promise.all([defineVioletSelect(registry), defineVioletSelect(registry)]);

    const scoped = registry.get("violet-option");
    const registered = await fastElementRegistry.whenRegistered("violet-option", registry);
    expect(registered.type).toBe(scoped);
    expect(registered.isDefined).toBe(true);
    expect((scoped as unknown as Observed).observedAttributes).toContain("value");
  });

  it("render an element's children from the scoped registry it was defined in (#2437)", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletSelect(registry);
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow(scopedShadow(registry));
    root.innerHTML = "<violet-select></violet-select>";
    const select = root.querySelector("violet-select") as HTMLElement;

    expect(select).toBeInstanceOf(VioletSelect);
    expect(select.constructor).toBe(registry.get("violet-select"));
    const shadow = select.shadowRoot as ShadowRoot & {
      customElementRegistry?: unknown;
      registry?: unknown;
    };
    expect(shadow.customElementRegistry ?? shadow.registry).toBe(registry);
    host.remove();
  });

  it("define an element's dependencies in the registry given, with its extensions", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletSelect(registry);

    expect(registry.get("violet-select")?.prototype).toBeInstanceOf(VioletSelect);
    expect(registry.get("violet-option")?.prototype).toBeInstanceOf(VioletOption);
    expect(registry.get("violet-button")).toBeUndefined();
    expect((registry.get("violet-select") as unknown as Observed).observedAttributes).toContain(
      "value",
    );
    expect((registry.get("violet-option") as unknown as Observed).observedAttributes).toContain(
      "value",
    );
  });

  it("do nothing when called again for the same registry", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletSelect(registry);
    await expect(defineVioletSelect(registry)).resolves.toBeUndefined();
    await expect(defineVioletSelect()).resolves.toBeUndefined();

    const scoped = registry.get("violet-select");
    await defineVioletSelect(registry);
    expect(registry.get("violet-select")).toBe(scoped);
    const observed = (scoped as unknown as Observed).observedAttributes;
    expect(observed.filter((name) => name === "value")).toHaveLength(1);
  });

  it("leave a tag another class already holds in that registry", async () => {
    class Other extends HTMLElement {}
    const registry = new CustomElementRegistry();
    registry.define("violet-button", Other);

    await expect(defineVioletButton(registry)).resolves.toBeUndefined();
    expect(registry.get("violet-button")).toBe(Other);
  });
});

describe("defineVioletElement", () => {
  it("defines the class itself globally and a subclass per scoped registry", async () => {
    class Probe extends FASTElement {}
    const partial = { name: "violet-define-probe", template: html`<span>probe</span>` };
    const first = new CustomElementRegistry();
    const second = new CustomElementRegistry();

    await defineVioletElement(Probe, partial, first);
    await defineVioletElement(Probe, partial, second);

    expect(first.get("violet-define-probe")?.prototype).toBeInstanceOf(Probe);
    expect(second.get("violet-define-probe")?.prototype).toBeInstanceOf(Probe);
    expect(first.get("violet-define-probe")).not.toBe(second.get("violet-define-probe"));
    expect(customElements.get("violet-define-probe")).toBeUndefined();

    await defineVioletElement(Probe, partial, customElements);
    expect(customElements.get("violet-define-probe")).toBe(Probe);
  });

  it("creates a child defined only in the scoped registry from that registry", async () => {
    class Child extends FASTElement {}
    class Parent extends FASTElement {}
    const registry = new CustomElementRegistry();
    await defineVioletElement(
      Child,
      { name: "violet-scope-child", template: html`<span>child</span>` },
      registry,
    );
    await defineVioletElement(
      Parent,
      { name: "violet-scope-parent", template: html`<violet-scope-child></violet-scope-child>` },
      registry,
    );
    expect(customElements.get("violet-scope-child")).toBeUndefined();

    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow(scopedShadow(registry));
    root.innerHTML = "<violet-scope-parent></violet-scope-parent>";
    const parent = root.querySelector("violet-scope-parent") as HTMLElement;
    const child = parent.shadowRoot?.querySelector("violet-scope-child");

    expect(child).toBeInstanceOf(Child);
    expect(child?.shadowRoot?.textContent).toBe("child");
    host.remove();
  });
});
