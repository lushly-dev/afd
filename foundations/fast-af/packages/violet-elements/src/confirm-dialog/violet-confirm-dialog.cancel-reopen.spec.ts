import { afterEach, describe, expect, it } from "vitest";
import "../button/violet-button.define";
import "./violet-confirm-dialog.define";
import type { VioletConfirmDialog } from "./violet-confirm-dialog";

/** Two frames and a task, so a toggle or close the browser queues has arrived. */
async function settled(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function renderDialog(): Promise<VioletConfirmDialog> {
  document.body.innerHTML = `<violet-confirm-dialog heading="Delete member?" message="This cannot be undone." confirm-label="Delete"></violet-confirm-dialog>`;
  await customElements.whenDefined("violet-confirm-dialog");
  await settled();
  return document.querySelector("violet-confirm-dialog") as VioletConfirmDialog;
}

function listen(target: EventTarget, types: string[]): Array<[string, unknown]> {
  const heard: Array<[string, unknown]> = [];
  for (const type of types) {
    target.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
  }
  return heard;
}

function part(dialog: VioletConfirmDialog, name: string): HTMLElement {
  return dialog.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) as HTMLElement;
}

describe("violet-confirm-dialog reopened by a cancel listener (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("announces the cancel's close with its reason, then the reopening as a script's", async () => {
    const dialog = await renderDialog();
    dialog.show();
    await settled();
    const heard = listen(dialog, ["open-change", "cancel"]);
    dialog.addEventListener("cancel", () => dialog.show(), { once: true });
    part(dialog, "cancel-button").click();
    await settled();
    expect(dialog.open).toBe(true);
    expect(heard).toEqual([
      ["cancel", null],
      ["open-change", { open: false, reason: "cancel" }],
      ["open-change", { open: true }],
    ]);
  });
});
