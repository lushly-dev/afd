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

  for (const type of ["modal", "alert"]) {
    it(`blocks background focus after moving a ${type} and returns focus on Escape`, async () => {
      const dialog = await renderDialog(type);
      const opener = document.body.appendChild(document.createElement("button"));
      const behind = document.body.appendChild(document.createElement("button"));
      opener.focus();
      const heard = listen(dialog, ["open-change"]);
      dialog.show();
      await settled();
      document.querySelector("#b")?.append(dialog);
      await settled();

      behind.focus();
      expect(document.activeElement).not.toBe(behind);
      expect(dialog.shadowRoot?.querySelector("dialog")?.matches(":modal")).toBe(true);
      await userEvent.keyboard("{Escape}");
      await settled();
      expect(document.activeElement).toBe(opener);
      expect(heard).toEqual([
        ["open-change", { open: true }],
        ["open-change", { open: false, reason: "keyboard" }],
      ]);
    });
  }

  it("updates the body tab stop as content resizes after a move", async () => {
    const dialog = await renderDialog();
    dialog.show();
    await settled();
    document.querySelector("#b")?.append(dialog);
    await settled();

    const content = dialog.querySelector("p") as HTMLElement;
    const body = dialog.shadowRoot?.querySelector(".body");
    content.style.blockSize = "4000px";
    await settled();
    expect(body?.getAttribute("tabindex")).toBe("0");
    content.style.blockSize = "";
    await settled();
    expect(body?.hasAttribute("tabindex")).toBe(false);
  });

  it("still tells Escape from a press outside", async () => {
    const dialog = await renderDialog("non-modal");
    dialog.show();
    await settled();
    document.querySelector("#b")?.append(dialog);
    await settled();
    const behind = document.body.appendChild(document.createElement("button"));
    behind.focus();
    expect(document.activeElement).toBe(behind);
    expect(dialog.shadowRoot?.querySelector("dialog")?.matches(":modal")).toBe(false);
    const heard = listen(dialog, ["open-change"]);
    (dialog.shadowRoot?.querySelector("dialog") as HTMLDialogElement | null)?.focus();
    await userEvent.keyboard("{Escape}");
    await settled();
    expect(heard).toEqual([["open-change", { open: false, reason: "keyboard" }]]);
  });
});
