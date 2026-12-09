import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";

import "../button/violet-button.define";
import "./violet-confirm-dialog.define";
import type { VioletConfirmDialog } from "./violet-confirm-dialog";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function renderDialog(
  attrs = "",
): Promise<{ dialog: VioletConfirmDialog; opener: HTMLElement }> {
  document.body.innerHTML = `
    <button id="opener" type="button">Remove member</button>
    <violet-confirm-dialog heading="Delete member?" message="This cannot be undone." confirm-label="Delete" ${attrs}></violet-confirm-dialog>
  `;
  await customElements.whenDefined("violet-confirm-dialog");
  await settle();
  return {
    dialog: document.querySelector("violet-confirm-dialog") as VioletConfirmDialog,
    opener: document.querySelector("#opener") as HTMLElement,
  };
}

function part(dialog: VioletConfirmDialog, name: string): HTMLElement | null {
  return dialog.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) ?? null;
}

function nativeDialog(dialog: VioletConfirmDialog): HTMLDialogElement | null {
  return part(dialog, "dialog")?.shadowRoot?.querySelector("dialog") ?? null;
}

async function openFrom(dialog: VioletConfirmDialog, opener: HTMLElement): Promise<void> {
  opener.focus();
  dialog.show();
  await settle();
}

describe("violet-confirm-dialog", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("defaults its labels and starts closed", async () => {
    document.body.innerHTML = "<violet-confirm-dialog></violet-confirm-dialog>";
    await customElements.whenDefined("violet-confirm-dialog");
    const dialog = document.querySelector("violet-confirm-dialog") as VioletConfirmDialog;
    expect(dialog.open).toBe(false);
    expect(dialog.confirmLabel).toBe("Confirm");
    expect(dialog.cancelLabel).toBe("Cancel");
    expect(dialog.destructive).toBe(false);
  });

  it("opens as a modal alertdialog named by heading and focuses Cancel", async () => {
    const { dialog, opener } = await renderDialog("destructive");
    await openFrom(dialog, opener);
    const native = nativeDialog(dialog);
    expect(native?.open).toBe(true);
    expect(native?.getAttribute("role")).toBe("alertdialog");
    expect(dialog.shadowRoot?.activeElement).toBe(part(dialog, "cancel-button"));
    expect(part(dialog, "confirm-button")?.getAttribute("appearance")).toBe("danger");
  });

  it("focuses Cancel when opened in the task that mounts it", async () => {
    const opener = document.createElement("violet-button");
    opener.textContent = "Remove member";
    const dialog = document.createElement("violet-confirm-dialog") as VioletConfirmDialog;
    dialog.setAttribute("heading", "Delete member?");
    queueMicrotask(() => {
      opener.focus();
      dialog.show();
    });
    document.body.append(opener, dialog);
    await settle();
    expect(dialog.shadowRoot?.activeElement).toBe(part(dialog, "cancel-button"));
  });

  it("fires confirm and stays open", async () => {
    const { dialog, opener } = await renderDialog();
    await openFrom(dialog, opener);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    dialog.addEventListener("confirm", onConfirm);
    dialog.addEventListener("cancel", onCancel);
    part(dialog, "confirm-button")?.click();
    await settle();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
  });

  it("cancels on Cancel, returning focus to the opener", async () => {
    const { dialog, opener } = await renderDialog();
    const onCancel = vi.fn();
    dialog.addEventListener("cancel", onCancel);
    await openFrom(dialog, opener);
    part(dialog, "cancel-button")?.click();
    await settle();
    expect(dialog.open).toBe(false);
    expect(nativeDialog(dialog)?.open).toBe(false);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
  });

  it("cancels on Escape without confirming, returning focus to the opener", async () => {
    const { dialog, opener } = await renderDialog();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    dialog.addEventListener("cancel", onCancel);
    dialog.addEventListener("confirm", onConfirm);
    await openFrom(dialog, opener);
    await userEvent.keyboard("{Escape}");
    await settle();
    expect(dialog.open).toBe(false);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  });

  it("fires nothing when the host closes it", async () => {
    const { dialog, opener } = await renderDialog();
    await openFrom(dialog, opener);
    const onCancel = vi.fn();
    dialog.addEventListener("cancel", onCancel);
    dialog.hide();
    await settle();
    expect(nativeDialog(dialog)?.open).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("while busy, disables Cancel, ignores confirm and keeps Escape from closing it", async () => {
    const { dialog, opener } = await renderDialog();
    await openFrom(dialog, opener);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    dialog.addEventListener("confirm", onConfirm);
    dialog.addEventListener("cancel", onCancel);
    part(dialog, "confirm-button")?.focus();
    dialog.busy = true;
    await settle();

    expect(part(dialog, "cancel-button")?.hasAttribute("disabled")).toBe(true);
    expect(part(dialog, "confirm-button")?.querySelector("violet-spinner")).not.toBeNull();
    part(dialog, "confirm-button")?.click();
    await userEvent.keyboard("{Escape}");
    await settle();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
    expect(nativeDialog(dialog)?.open).toBe(true);
  });

  it("stays open and fires no cancel when closed natively while busy", async () => {
    const { dialog, opener } = await renderDialog();
    await openFrom(dialog, opener);
    const onCancel = vi.fn();
    dialog.addEventListener("cancel", onCancel);
    dialog.busy = true;
    await settle();
    expect(part(dialog, "confirm-button")?.getAttribute("aria-description")).toBe("Working");

    // What a second Escape does once the browser stops letting the dialog refuse it.
    nativeDialog(dialog)?.close();
    await settle();
    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
    expect(nativeDialog(dialog)?.open).toBe(true);
    expect(dialog.shadowRoot?.activeElement).toBe(part(dialog, "confirm-button"));

    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard("{Escape}");
    await settle();
    expect(onCancel).not.toHaveBeenCalled();
    expect(nativeDialog(dialog)?.open).toBe(true);

    dialog.busy = false;
    dialog.hide();
    await settle();
    expect(onCancel).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps the inner dialog's open-change and request-close inside it, and announces its own (#4226)", async () => {
    const { dialog, opener } = await renderDialog();
    const heard: Array<[string, unknown]> = [];
    const record = (event: Event) => heard.push([event.type, (event as CustomEvent).detail]);
    document.body.addEventListener("open-change", record);
    document.body.addEventListener("request-close", record);
    document.body.addEventListener("cancel", record);
    await openFrom(dialog, opener);
    await userEvent.keyboard("{Escape}");
    await settle();
    document.body.removeEventListener("open-change", record);
    document.body.removeEventListener("request-close", record);
    document.body.removeEventListener("cancel", record);
    expect(dialog.open).toBe(false);
    // Only the confirm dialog's own: the script's opening echoed, then Escape's cancel and close.
    expect(heard).toEqual([
      ["open-change", { open: true }],
      ["cancel", null],
      ["open-change", { open: false, reason: "keyboard" }],
    ]);
  });

  it("falls back to the inner dialog's name without a heading", async () => {
    document.body.innerHTML = "<violet-confirm-dialog open></violet-confirm-dialog>";
    await customElements.whenDefined("violet-confirm-dialog");
    await settle();
    const dialog = document.querySelector("violet-confirm-dialog") as VioletConfirmDialog;
    expect(part(dialog, "heading")).toBeNull();
    expect(nativeDialog(dialog)?.getAttribute("aria-label")).toBe("Dialog");
  });

  it("opens when open is set in markup", async () => {
    const { dialog } = await renderDialog("open");
    expect(nativeDialog(dialog)?.open).toBe(true);
    expect(dialog.shadowRoot?.activeElement).toBe(part(dialog, "cancel-button"));
  });

  it("shows error-message in an alert inside the dialog", async () => {
    const { dialog, opener } = await renderDialog();
    await openFrom(dialog, opener);
    const error = part(dialog, "error");
    expect(error?.hidden).toBe(true);
    dialog.errorMessage = "The server refused the request.";
    await settle();
    expect(error?.hidden).toBe(false);
    expect(error?.textContent?.trim()).toBe("The server refused the request.");
    expect(error?.shadowRoot?.querySelector('[part="copy"]')?.getAttribute("role")).toBe("alert");
  });
});

describe("violet-confirm-dialog returnFocusTo (#3976)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("passes returnFocusTo to its dialog, so Cancel returns focus there", async () => {
    const { dialog, opener } = await renderDialog();
    const intermediate = document.createElement("button");
    intermediate.textContent = "Intermediate";
    document.body.append(intermediate);
    dialog.returnFocusTo = opener;
    await openFrom(dialog, intermediate);

    const seen: Element[] = [];
    const record = (event: FocusEvent) => seen.push(event.target as Element);
    document.addEventListener("focusin", record);
    await userEvent.keyboard("{Escape}");
    await settle();
    document.removeEventListener("focusin", record);

    expect(nativeDialog(dialog)?.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(seen).not.toContain(intermediate);
  });
});

describe("violet-confirm-dialog's open-change (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("echoes a script's show and hide once each, gives Cancel its reason, and a no-op write nothing", async () => {
    const { dialog } = await renderDialog();
    const heard: Array<[string, unknown]> = [];
    for (const type of ["open-change", "cancel", "confirm"]) {
      dialog.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
    }
    dialog.show();
    await settle();
    dialog.open = true;
    dialog.hide();
    await settle();
    dialog.show();
    await settle();
    part(dialog, "confirm-button")?.click();
    part(dialog, "cancel-button")?.click();
    await settle();
    expect(heard).toEqual([
      ["open-change", { open: true }],
      ["open-change", { open: false }],
      ["open-change", { open: true }],
      ["confirm", null],
      ["cancel", null],
      ["open-change", { open: false, reason: "cancel" }],
    ]);
  });
});
