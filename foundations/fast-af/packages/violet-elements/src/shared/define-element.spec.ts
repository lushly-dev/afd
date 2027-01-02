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
const { VioletRadio } = await import("../radio/violet-radio");
const { defineVioletRadio } = await import("../radio/violet-radio.define");
const { VioletRadioGroup, violetRadioGroupDefinition } = await import(
  "../radio-group/violet-radio-group"
);
const { defineVioletRadioGroup } = await import("../radio-group/violet-radio-group.define");
const { defineVioletTabs } = await import("../tabs/violet-tabs.define");
const { defineVioletElement } = await import("./define-element");

type Observed = { observedAttributes: string[] };

/** A connected shadow root given `registry`; remove its host when done. */
function scopedRoot(registry: CustomElementRegistry): ShadowRoot {
  const host = document.createElement("div");
  document.body.append(host);
  return host.attachShadow({ mode: "open", customElementRegistry: registry } as ShadowRootInit);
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
    const root = host.attachShadow({
      mode: "open",
      customElementRegistry: registry,
    } as ShadowRootInit);
    root.innerHTML = "<violet-select></violet-select>";
    const select = root.querySelector("violet-select") as HTMLElement;

    expect(select).toBeInstanceOf(VioletSelect);
    expect(select.constructor).toBe(registry.get("violet-select"));
    expect((root as ShadowRoot & { customElementRegistry?: unknown }).customElementRegistry).toBe(
      registry,
    );
    const shadow = select.shadowRoot as ShadowRoot & {
      customElementRegistry?: unknown;
      registry?: unknown;
    };
    expect(shadow.customElementRegistry ?? shadow.registry).toBe(registry);
    host.remove();
  });

  it("upgrade a select's owned options from its scoped registry, not the global one (#4280)", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletSelect(registry);
    const root = scopedRoot(registry);
    // Parsed markup upgrades in tree order, so the select connects and asks for its options while
    // they are still undefined (#1172).
    root.innerHTML =
      '<violet-select><violet-option value="a">Alpha</violet-option>' +
      '<violet-option value="b" selected>Beta</violet-option></violet-select>';

    const scopedOption = registry.get("violet-option");
    const select = root.querySelector("violet-select") as InstanceType<typeof VioletSelect>;
    expect(select.constructor).toBe(registry.get("violet-select"));
    for (const option of root.querySelectorAll("violet-option")) {
      expect(option.constructor).toBe(scopedOption);
    }
    expect(select.value).toBe("b");
    expect(select.options.map((option) => option.constructor)).toEqual([
      scopedOption,
      scopedOption,
    ]);
    root.host.remove();
  });

  it("upgrade a radio group's radios from its scoped registry (#4280)", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletRadioGroup(registry);
    const root = scopedRoot(registry);
    root.innerHTML =
      '<violet-radio-group disabled><violet-radio value="a">A</violet-radio></violet-radio-group>' +
      '<violet-radio-group value="b"><violet-radio value="a">A</violet-radio><violet-radio value="b">B</violet-radio></violet-radio-group>';

    const [disabledGroup, selectedGroup] = Array.from(
      root.querySelectorAll("violet-radio-group"),
    ) as Array<HTMLElement & { value: string }>;
    const radio = disabledGroup.querySelector("violet-radio") as InstanceType<typeof VioletRadio>;
    expect(radio.constructor).toBe(registry.get("violet-radio"));
    expect(radio.effectiveDisabled).toBe(true);

    const radios = Array.from(selectedGroup.querySelectorAll("violet-radio")) as Array<
      InstanceType<typeof VioletRadio>
    >;
    expect(radios.map((item) => item.constructor)).toEqual([
      registry.get("violet-radio"),
      registry.get("violet-radio"),
    ]);
    expect(selectedGroup.value).toBe("b");
    expect(radios.map((item) => item.checked)).toEqual([false, true]);
    expect(radios.map((item) => item.tabIndex)).toEqual([-1, 0]);
    root.host.remove();
  });

  it("synchronizes a scoped radio group once its radios are defined later", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletElement(VioletRadioGroup, violetRadioGroupDefinition, registry);
    const root = scopedRoot(registry);
    root.innerHTML =
      '<violet-radio-group value="b"><violet-radio value="a">A</violet-radio><violet-radio value="b">B</violet-radio></violet-radio-group>';

    const group = root.querySelector("violet-radio-group") as InstanceType<typeof VioletRadioGroup>;
    expect(group.value).toBe("b");

    await defineVioletRadio(registry);
    await Promise.resolve();

    const radios = Array.from(group.querySelectorAll("violet-radio")) as Array<
      InstanceType<typeof VioletRadio>
    >;
    expect(radios.map((item) => item.constructor)).toEqual([
      registry.get("violet-radio"),
      registry.get("violet-radio"),
    ]);
    expect(group.value).toBe("b");
    expect(radios.map((item) => item.checked)).toEqual([false, true]);
    expect(radios.map((item) => item.tabIndex)).toEqual([-1, 0]);
    root.host.remove();
  });

  it("upgrade a tab list's tabs and panels from its scoped registry (#4280)", async () => {
    const registry = new CustomElementRegistry();
    await defineVioletTabs(registry);
    const root = scopedRoot(registry);
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener("error", onError);
    try {
      root.innerHTML =
        '<violet-tabs activeid="t2"><violet-tab id="t1">One</violet-tab>' +
        '<violet-tab id="t2">Two</violet-tab><violet-tab-panel>1</violet-tab-panel>' +
        "<violet-tab-panel>2</violet-tab-panel></violet-tabs>";
    } finally {
      window.removeEventListener("error", onError);
    }

    expect(errors).toEqual([]);
    const [first, second] = root.querySelectorAll("violet-tab");
    expect(second.constructor).toBe(registry.get("violet-tab"));
    expect(first.getAttribute("aria-selected")).toBe("false");
    expect(second.getAttribute("aria-selected")).toBe("true");
    root.host.remove();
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
    const root = host.attachShadow({
      mode: "open",
      customElementRegistry: registry,
    } as ShadowRootInit);
    root.innerHTML = "<violet-scope-parent></violet-scope-parent>";
    const parent = root.querySelector("violet-scope-parent") as HTMLElement;
    const child = parent.shadowRoot?.querySelector("violet-scope-child");

    expect(child).toBeInstanceOf(Child);
    expect(child?.shadowRoot?.textContent).toBe("child");
    host.remove();
  });
});
