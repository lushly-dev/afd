import { afterEach, describe, expect, it } from "vitest";

import "./violet-confirm-dialog.define";
import type { VioletConfirmDialog } from "./violet-confirm-dialog";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

describe("violet-confirm-dialog cancel", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("returns focus to the opener when a cancel listener removes the dialog", async () => {
    document.body.innerHTML = `
      <button id="opener" type="button">Remove member</button>
      <violet-confirm-dialog heading="Delete member?"></violet-confirm-dialog>
    `;
    await customElements.whenDefined("violet-confirm-dialog");
    await settle();
    const dialog = document.querySelector("violet-confirm-dialog") as VioletConfirmDialog;
    const opener = document.querySelector("#opener") as HTMLElement;
    dialog.addEventListener("cancel", () => dialog.remove());
    opener.focus();
    dialog.show();
    await settle();

    dialog.shadowRoot?.querySelector<HTMLElement>('[part="cancel-button"]')?.click();
    await settle();
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});
