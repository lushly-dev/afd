import { afterEach, describe, expect, it } from "vitest";

import "../radio/violet-radio.define";
import type { VioletRadio } from "../radio/violet-radio";
import "./violet-radio-group.define";
import type { VioletRadioGroup } from "./violet-radio-group";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function createRadio(value: string, label: string): VioletRadio {
  const radio = document.createElement("violet-radio") as VioletRadio;
  radio.value = value;
  radio.textContent = label;
  return radio;
}

async function renderGroup(initial = "broadcast"): Promise<{
  form: HTMLFormElement;
  group: VioletRadioGroup;
  radios: VioletRadio[];
}> {
  document.body.innerHTML = "";

  const form = document.createElement("form");
  const group = document.createElement("violet-radio-group") as VioletRadioGroup;
  group.label = "Propagation method";
  group.name = "propagationMethod";
  group.required = true;
  group.value = initial;

  const radios = [
    createRadio("broadcast", "Broadcast sowing"),
    createRadio("direct", "Direct seed"),
    createRadio("transplant", "Tray transplant"),
  ];

  radios.forEach((radio) => {
    group.append(radio);
  });
  form.append(group);
  document.body.append(form);

  await customElements.whenDefined("violet-radio-group");
  await nextFrame();

  return { form, group, radios };
}

describe("violet-radio-group", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("selects a clicked radio and writes the selected value to form data", async () => {
    const { form, group, radios } = await renderGroup();

    expect(group.checkValidity()).toBe(true);

    const secondRadioControl = radios[1]?.shadowRoot?.querySelector(".root") as HTMLElement | null;
    secondRadioControl?.click();
    await nextFrame();

    expect(group.value).toBe("direct");
    expect(radios[1]?.checked).toBe(true);
    expect(radios[0]?.checked).toBe(false);
    expect(group.checkValidity()).toBe(true);

    const formData = new FormData(form);
    expect(formData.get("propagationMethod")).toBe("direct");
  });

  it("resets a moved required group to no selection", async () => {
    const { form, group, radios } = await renderGroup("");
    group.value = "direct";
    await nextFrame();
    expect(form.checkValidity()).toBe(true);
    form.appendChild(group);
    form.reset();
    await nextFrame();

    expect(group.value).toBe("");
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    expect(form.checkValidity()).toBe(false);
    expect(new FormData(form).has("propagationMethod")).toBe(false);
  });

  it("supports roving keyboard selection and form reset", async () => {
    const { form, group, radios } = await renderGroup();

    radios[0]?.focus();
    expect(document.activeElement).toBe(radios[0]);
    radios[0]?.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowDown",
      }),
    );
    await nextFrame();

    expect(group.value).toBe("direct");
    expect(radios[1]?.tabIndex).toBe(0);
    expect(radios[1]?.checked).toBe(true);
    expect(document.activeElement).toBe(radios[1]);

    form.appendChild(group);
    form.reset();
    await nextFrame();
    expect(form.checkValidity()).toBe(true);
    expect(new FormData(form).get("propagationMethod")).toBe("broadcast");

    expect(group.value).toBe("broadcast");
    expect(radios[0]?.checked).toBe(true);
    expect(radios[1]?.checked).toBe(false);
  });

  it.each([" ", "Enter"])("focuses and selects an unchecked radio with %s", async (key) => {
    const { group, radios } = await renderGroup();
    const previousControl = document.createElement("button");
    document.body.prepend(previousControl);

    previousControl.focus();
    expect(document.activeElement).toBe(previousControl);

    radios[1]?.focus();
    expect(document.activeElement).toBe(radios[1]);

    radios[1]?.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key,
      }),
    );
    await nextFrame();

    expect(group.value).toBe("direct");
    expect(radios[1]?.checked).toBe(true);
    expect(radios[1]?.tabIndex).toBe(0);
    expect(document.activeElement).toBe(radios[1]);
  });

  it("does not throw when a child radio has not been upgraded yet", async () => {
    const { group, radios } = await renderGroup();
    const pending = createRadio("late", "Late radio");
    // Simulate a radio whose element class has not been applied yet.
    (pending as unknown as { setGroupDisabled?: unknown }).setGroupDisabled = undefined;
    group.append(pending);

    expect(() => group.handleSlotChange()).not.toThrow();
    expect(group.radios).toContain(pending);
    expect(radios[0]?.checked).toBe(true);
  });

  it("clears every radio and the form entry when a script writes an empty value", async () => {
    const { form, group, radios } = await renderGroup();
    const direct = radios[1]?.shadowRoot?.querySelector(".root") as HTMLElement;
    direct.click();
    await nextFrame();
    expect(group.value).toBe("direct");

    group.value = "";
    await nextFrame();

    expect(group.value).toBe("");
    expect(radios.map((radio) => radio.checked)).toEqual([false, false, false]);
    expect(new FormData(form).get("propagationMethod")).toBe(null);
  });

  it("keeps an authored value from markup, sets one tab stop, and restores it on reset", async () => {
    document.body.innerHTML = `
      <form>
        <violet-radio-group name="pick" required value="b">
          <violet-radio value="a">A</violet-radio>
          <violet-radio value="b">B</violet-radio>
        </violet-radio-group>
      </form>
    `;
    await customElements.whenDefined("violet-radio-group");
    await nextFrame();

    const form = document.querySelector("form") as HTMLFormElement;
    const group = form.querySelector("violet-radio-group") as VioletRadioGroup;
    const radios = Array.from(form.querySelectorAll("violet-radio")) as VioletRadio[];

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(group.checkValidity()).toBe(true);
    expect(new FormData(form).get("pick")).toBe("b");

    (radios[0]?.shadowRoot?.querySelector(".root") as HTMLElement | null)?.click();
    await nextFrame();
    expect(group.value).toBe("a");
    expect(new FormData(form).get("pick")).toBe("a");

    form.reset();
    await nextFrame();

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(group.checkValidity()).toBe(true);
    expect(new FormData(form).get("pick")).toBe("b");
  });

  it("adopts a checked radio from markup, sets one tab stop, and restores it on reset", async () => {
    document.body.innerHTML = `
      <form>
        <violet-radio-group name="pick" required>
          <violet-radio value="a">A</violet-radio>
          <violet-radio value="b" checked>B</violet-radio>
        </violet-radio-group>
      </form>
    `;
    await customElements.whenDefined("violet-radio-group");
    await nextFrame();

    const form = document.querySelector("form") as HTMLFormElement;
    const group = form.querySelector("violet-radio-group") as VioletRadioGroup;
    const radios = Array.from(form.querySelectorAll("violet-radio")) as VioletRadio[];

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(group.checkValidity()).toBe(true);
    expect(new FormData(form).get("pick")).toBe("b");

    (radios[0]?.shadowRoot?.querySelector(".root") as HTMLElement | null)?.click();
    await nextFrame();
    expect(group.value).toBe("a");

    form.reset();
    await nextFrame();

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(group.checkValidity()).toBe(true);
    expect(new FormData(form).get("pick")).toBe("b");
  });

  it("keeps an authored value until radios arrive and then saves it for reset", async () => {
    document.body.innerHTML = `
      <form>
        <violet-radio-group name="pick" required value="b"></violet-radio-group>
      </form>
    `;
    await customElements.whenDefined("violet-radio-group");
    await nextFrame();

    const form = document.querySelector("form") as HTMLFormElement;
    const group = form.querySelector("violet-radio-group") as VioletRadioGroup;
    const radios = [createRadio("a", "A"), createRadio("b", "B")];
    group.append(...radios);
    await nextFrame();

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(group.checkValidity()).toBe(true);
    expect(new FormData(form).get("pick")).toBe("b");

    (radios[0]?.shadowRoot?.querySelector(".root") as HTMLElement | null)?.click();
    await nextFrame();
    expect(group.value).toBe("a");

    form.reset();
    await nextFrame();

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(new FormData(form).get("pick")).toBe("b");
  });

  it("preserves an authored value across a form reset before radios arrive", async () => {
    document.body.innerHTML = `
      <form>
        <violet-radio-group name="pick" required value="b"></violet-radio-group>
      </form>
    `;
    await customElements.whenDefined("violet-radio-group");
    await nextFrame();

    const form = document.querySelector("form") as HTMLFormElement;
    const group = form.querySelector("violet-radio-group") as VioletRadioGroup;
    form.reset();
    await nextFrame();
    expect(group.value).toBe("b");

    const radios = [createRadio("a", "A"), createRadio("b", "B")];
    group.append(...radios);
    await nextFrame();

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(new FormData(form).get("pick")).toBe("b");
  });

  it("restores the tab stop and form value after a fieldset is disabled and re-enabled", async () => {
    document.body.innerHTML = `
      <form>
        <fieldset>
          <violet-radio-group name="pick" required>
            <violet-radio value="a">A</violet-radio>
            <violet-radio value="b">B</violet-radio>
          </violet-radio-group>
        </fieldset>
      </form>
    `;
    await customElements.whenDefined("violet-radio-group");
    await nextFrame();

    const form = document.querySelector("form") as HTMLFormElement;
    const fieldset = form.querySelector("fieldset") as HTMLFieldSetElement;
    const group = form.querySelector("violet-radio-group") as VioletRadioGroup;
    const radios = Array.from(form.querySelectorAll("violet-radio")) as VioletRadio[];

    (radios[1]?.shadowRoot?.querySelector(".root") as HTMLElement | null)?.click();
    await nextFrame();
    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(new FormData(form).get("pick")).toBe("b");

    fieldset.disabled = true;
    await nextFrame();
    await nextFrame();

    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1]);
    expect(new FormData(form).has("pick")).toBe(false);

    fieldset.disabled = false;
    await nextFrame();
    await nextFrame();

    expect(group.value).toBe("b");
    expect(radios.map((radio) => radio.checked)).toEqual([false, true]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    expect(new FormData(form).get("pick")).toBe("b");
  });

  it("clears selection and form validity when all radios are removed from an initialized group", async () => {
    document.body.innerHTML = `
      <form>
        <violet-radio-group name="pick" required value="b">
          <violet-radio value="a">A</violet-radio>
          <violet-radio value="b">B</violet-radio>
        </violet-radio-group>
      </form>
    `;
    await customElements.whenDefined("violet-radio-group");
    await nextFrame();

    const form = document.querySelector("form") as HTMLFormElement;
    const group = form.querySelector("violet-radio-group") as VioletRadioGroup;

    expect(group.value).toBe("b");
    expect(group.checkValidity()).toBe(true);
    expect(new FormData(form).get("pick")).toBe("b");

    group.replaceChildren();
    await nextFrame();

    expect(group.value).toBe("");
    expect(group.checkValidity()).toBe(false);
    expect(group.validity.valueMissing).toBe(true);
    expect(new FormData(form).has("pick")).toBe(false);
  });
});
