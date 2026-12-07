import { describe, expect, it, onTestFinished } from "vitest";
import { userEvent } from "vitest/browser";

import "../option/violet-option.define";
import "./violet-combobox.define";
import type { VioletCombobox } from "./violet-combobox";

// A person's close with focus moving away (#4224): Tab or a press outside puts the text back
// once, and the native `change` that follows the blur commits nothing more. A script's focus
// move closes the same way (#4576).

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function createOption(label: string, value: string): HTMLElement {
  const option = document.createElement("violet-option");
  option.setAttribute("value", value);
  option.textContent = label;
  return option;
}

function getInput(combobox: VioletCombobox): HTMLInputElement {
  const input = combobox.shadowRoot?.querySelector<HTMLInputElement>('input[role="combobox"]');
  if (!input) {
    throw new Error("Expected combobox input to render.");
  }
  return input;
}

async function typeUnmatched(): Promise<{
  combobox: VioletCombobox;
  outside: HTMLButtonElement;
  events: Array<[string, unknown]>;
}> {
  document.body.innerHTML = "";
  const combobox = document.createElement("violet-combobox") as VioletCombobox;
  combobox.label = "Seed source";
  combobox.append(
    createOption("Regional catalog", "regional"),
    createOption("Local co-op", "coop"),
  );
  const outside = document.createElement("button");
  outside.textContent = "Elsewhere";
  // Above the combobox, so the open panel never covers it.
  document.body.append(outside, combobox);
  await nextFrame();
  await userEvent.click(getInput(combobox));
  await userEvent.keyboard("xyz");
  await nextFrame();
  const events: Array<[string, unknown]> = [];
  const listening = new AbortController();
  onTestFinished(() => listening.abort());
  for (const type of ["input", "change"]) {
    combobox.addEventListener(type, (event) => events.push([type, (event as CustomEvent).detail]), {
      signal: listening.signal,
    });
  }
  return { combobox, outside, events };
}

describe("violet-combobox closed by a person moving focus away", () => {
  it("clears unmatched text on Tab with one input and one change", async () => {
    const { combobox, events } = await typeUnmatched();

    await userEvent.tab();
    await nextFrame();

    expect(events).toEqual([
      ["input", { value: "" }],
      ["change", { value: "" }],
    ]);
    expect(combobox.value).toBe("");
  });

  it("clears unmatched text on a press outside with one input and one change", async () => {
    const { combobox, outside, events } = await typeUnmatched();

    await userEvent.click(outside);
    await nextFrame();

    expect(events).toEqual([
      ["input", { value: "" }],
      ["change", { value: "" }],
    ]);
    expect(combobox.value).toBe("");
  });

  it("clears unmatched text once when a script moves focus away (#4576)", async () => {
    const { combobox, outside, events } = await typeUnmatched();

    outside.focus();
    await nextFrame();

    expect(events).toEqual([
      ["input", { value: "" }],
      ["change", { value: "" }],
    ]);
    expect(combobox.value).toBe("");
    expect(combobox.open).toBe(false);
  });

  it("commits cleared text once when a script moves focus away and the close keeps it", async () => {
    const { combobox, outside, events } = await typeUnmatched();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{Backspace}{Backspace}{Backspace}");
    await nextFrame();
    expect(combobox.open).toBe(true);
    events.length = 0;

    outside.focus();
    await nextFrame();

    expect(events).toEqual([["change", { value: "" }]]);
    expect(combobox.open).toBe(false);
  });

  it("commits a later edit once after a focused combobox is moved in the page", async () => {
    // Firefox and WebKit fire no focusout when a focused element is removed.
    const { combobox, events } = await typeUnmatched();
    combobox.remove();
    document.body.append(combobox);
    await nextFrame();
    events.length = 0;
    const input = getInput(combobox);

    input.value = "custom";
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));

    expect(events).toEqual([
      ["input", { value: "custom" }],
      ["change", { value: "custom" }],
    ]);
  });

  it("commits typed text when focus leaves for no element, keeping the list open", async () => {
    const { combobox, events } = await typeUnmatched();

    getInput(combobox).blur();
    await nextFrame();

    expect(events).toEqual([["change", { value: "xyz" }]]);
    expect(combobox.value).toBe("xyz");
    expect(combobox.open).toBe(true);
  });
});
