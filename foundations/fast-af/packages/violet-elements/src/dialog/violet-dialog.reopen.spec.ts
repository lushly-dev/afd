import { afterEach, describe, expect, it } from "vitest";
import "./violet-dialog.define";
import type { VioletDialog } from "./violet-dialog";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** Two frames and a task, so a toggle or close the browser queues has arrived. */
async function settled(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function listen(target: EventTarget, types: string[]): Array<[string, unknown]> {
  const heard: Array<[string, unknown]> = [];
  for (const type of types) {
    target.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
  }
  return heard;
}

async function renderDialog(): Promise<VioletDialog> {
  document.body.innerHTML = `<violet-dialog><span slot="title">Confirm</span><p>Sure?</p></violet-dialog>`;
  await customElements.whenDefined("violet-dialog");
  await nextFrame();
  return document.querySelector("violet-dialog") as VioletDialog;
}

describe("violet-dialog reopened in the task it closed in (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("announces a person's close before a reopening in the same task", async () => {
    const dialog = await renderDialog();
    dialog.show();
    await settled();
    const heard = listen(dialog, ["open-change"]);
    dialog.requestClose("close-button");
    dialog.show();
    await settled();
    expect(dialog.open).toBe(true);
    expect(heard).toEqual([
      ["open-change", { open: false, reason: "close-button" }],
      ["open-change", { open: true }],
    ]);
  });
});
