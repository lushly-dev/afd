import { afterEach, describe, expect, it } from "vitest";
import "./violet-dialog.define";
import type { VioletDialog } from "./violet-dialog";

/** Two frames and a task, so a toggle or close the browser queues has arrived. */
async function settled(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("violet-dialog's open-change and open (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("reads open as its detail says, for a close followed by a reopening in one task", async () => {
    document.body.innerHTML = `<violet-dialog><span slot="title">Confirm</span><p>Sure?</p></violet-dialog>`;
    await customElements.whenDefined("violet-dialog");
    const dialog = document.querySelector("violet-dialog") as VioletDialog;
    dialog.show();
    await settled();
    const read: Array<[boolean, boolean]> = [];
    dialog.addEventListener("open-change", (event) => {
      read.push([(event as CustomEvent<{ open: boolean }>).detail.open, dialog.open]);
    });
    dialog.requestClose("close-button");
    dialog.show();
    await settled();
    expect(read).toEqual([
      [false, false],
      [true, true],
    ]);
  });
});
