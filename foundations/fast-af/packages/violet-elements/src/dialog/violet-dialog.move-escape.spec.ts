import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import "./violet-dialog.define";
import type { VioletDialog } from "./violet-dialog";

/** Two frames and a task, so a toggle or close the browser queues has arrived. */
async function settled(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function renderDialog(type = "modal"): Promise<VioletDialog> {
  document.body.innerHTML = `<div id="a"><violet-dialog type="${type}"><span slot="title">Confirm</span><p>Sure?</p></violet-dialog></div><div id="b"></div>`;
  await customElements.whenDefined("violet-dialog");
  await settled();
  return document.querySelector("violet-dialog") as VioletDialog;
}

function listen(target: EventTarget, types: string[]): Array<[string, unknown]> {
  const heard: Array<[string, unknown]> = [];
  for (const type of types) {
    target.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
  }
  return heard;
}

describe("violet-dialog moved while open (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("still tells Escape from a press outside", async () => {
    const dialog = await renderDialog("non-modal");
    dialog.show();
    await settled();
    document.querySelector("#b")?.append(dialog);
    await settled();
    const heard = listen(dialog, ["open-change"]);
    (dialog.shadowRoot?.querySelector("dialog") as HTMLDialogElement | null)?.focus();
    await userEvent.keyboard("{Escape}");
    await settled();
    expect(heard).toEqual([["open-change", { open: false, reason: "keyboard" }]]);
  });
});
