import { describe, expect, it, onTestFinished, vi } from "vitest";
import { userEvent } from "vitest/browser";

import "../option/violet-option.define";
import "./violet-combobox.define";
import type { VioletCombobox } from "./violet-combobox";

// Options that arrive after a script's choice (#4224): kept apart from violet-combobox.spec.ts
// so the review finding it answers has its own test file to prove. Options that change with no
// choice made leave a person's uncommitted edit to be committed (#4576).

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

describe("violet-combobox with late options", () => {
  it("commits nothing after late options resolve a script's choice", async () => {
    document.body.innerHTML = "";
    const combobox = document.createElement("violet-combobox") as VioletCombobox;
    combobox.label = "Seed source";
    document.body.append(combobox);
    await nextFrame();
    combobox.selectedOptionValue = "coop";
    combobox.append(
      createOption("Regional catalog", "regional"),
      createOption("Local co-op", "coop"),
    );
    await nextFrame();
    expect(getInput(combobox).value).toBe("Local co-op");
    const handler = vi.fn();
    combobox.addEventListener("change", handler);

    getInput(combobox).dispatchEvent(new Event("change", { bubbles: true }));

    expect(handler).not.toHaveBeenCalled();
  });

  it("still commits a person's cleared text after the options change (#4576)", async () => {
    document.body.innerHTML = "";
    const combobox = document.createElement("violet-combobox") as VioletCombobox;
    combobox.label = "Seed source";
    combobox.append(createOption("Regional catalog", "regional"));
    const outside = document.createElement("button");
    outside.textContent = "Elsewhere";
    document.body.append(outside, combobox);
    await nextFrame();
    await userEvent.click(getInput(combobox));
    await userEvent.keyboard("ab{Enter}");
    expect(combobox.value).toBe("ab");
    await userEvent.keyboard("{Backspace}{Backspace}");
    combobox.hide(false);
    const changes: unknown[] = [];
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    combobox.addEventListener("change", (event) => changes.push((event as CustomEvent).detail), {
      signal: listening.signal,
    });

    combobox.append(createOption("Local co-op", "coop"));
    await nextFrame();
    outside.focus();
    await nextFrame();

    expect(changes).toEqual([{ value: "" }]);
  });
});
