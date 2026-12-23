import { afterEach, beforeEach, describe, expect, it } from "vitest";

import "../option/violet-option.define";
import "./violet-combobox.define";
import type { VioletCombobox } from "./violet-combobox";

/*
 * Consumers written for 0.2.0-preview.8 beside current ones (#5616). The tests named
 * "a preview.8 consumer" use only what that release documented and also pass on its sources.
 * They go with the deprecated `selectedValue` in Violet 1.0 (#5130).
 */

type Heard = Array<[type: string, detail: unknown]>;

/** Records each event of the given types, in the order the host emits them. */
function hear(element: HTMLElement, ...types: string[]): Heard {
  const heard: Heard = [];
  for (const type of types) {
    element.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
  }
  return heard;
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function render<T extends HTMLElement>(markup: string): Promise<T> {
  document.body.innerHTML = markup;
  await nextFrame();
  await nextFrame();
  return document.body.firstElementChild as T;
}

function press(host: HTMLElement, selector: string): void {
  const button = host.shadowRoot?.querySelector<HTMLElement>(selector);
  if (!button) {
    throw new Error(`Expected ${selector} in <${host.localName}>.`);
  }
  button.click();
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("combobox's selectedValue (#5616)", () => {
  let combobox: VioletCombobox;
  beforeEach(async () => {
    combobox = await render(
      `<violet-combobox label="Seed source">
        <violet-option value="regional">Regional catalog</violet-option>
        <violet-option value="coop">Local co-op</violet-option>
      </violet-combobox>`,
    );
  });
  const choose = (value: string) => {
    combobox.show();
    const option = combobox.querySelector(`violet-option[value="${value}"]`) as HTMLElement;
    press(option, '[part="control"]');
  };
  const type = (text: string) => {
    const input = combobox.shadowRoot?.querySelector("input") as HTMLInputElement;
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    return input;
  };

  it("reaches a preview.8 consumer of change with the choice and its label", () => {
    const heard: unknown[] = [];
    combobox.addEventListener("change", (event) => {
      const { value, selectedValue, label } = (event as CustomEvent).detail;
      heard.push({ value, selectedValue, label });
    });
    choose("coop");
    expect(heard).toEqual([{ value: "Local co-op", selectedValue: "coop", label: "Local co-op" }]);
  });

  it("reaches a preview.8 consumer of input when typing drops the choice", () => {
    choose("coop");
    const heard: unknown[] = [];
    combobox.addEventListener("input", (event) => {
      const { value, selectedValue } = (event as unknown as CustomEvent).detail;
      heard.push({ value, selectedValue });
    });
    type("Local co-ops");
    expect(heard).toEqual([{ value: "Local co-ops", selectedValue: "" }]);
  });

  it("carries the same value as selectedOptionValue on input and change, for one choice", () => {
    const heard = hear(combobox, "input", "change");
    choose("coop");
    expect(combobox.selectedOptionValue).toBe("coop");
    const chosen = {
      value: "Local co-op",
      selectedOptionValue: "coop",
      selectedValue: "coop",
      label: "Local co-op",
    };
    expect(heard).toEqual([
      ["input", chosen],
      ["change", chosen],
    ]);

    heard.length = 0;
    type("Local co-ops");
    const dropped = { value: "Local co-ops", selectedOptionValue: "", selectedValue: "" };
    expect(heard).toEqual([
      ["input", dropped],
      ["change", dropped],
    ]);
  });

  it("adds neither field to a text-only event, and no event to an unchanged choice", () => {
    const heard = hear(combobox, "input", "change");
    type("co").dispatchEvent(new Event("change", { bubbles: true }));
    expect(heard).toEqual([
      ["input", { value: "co" }],
      ["change", { value: "co" }],
    ]);

    choose("coop");
    heard.length = 0;
    choose("coop");
    expect(heard).toEqual([]);
  });
});
