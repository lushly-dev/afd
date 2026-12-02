import { afterEach, describe, expect, it, vi } from "vitest";

import "./violet-undo-notice.define";
import type { VioletUndoNotice } from "./violet-undo-notice";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function renderNotice(attrs = ""): Promise<VioletUndoNotice> {
  document.body.innerHTML = `<violet-undo-notice ${attrs}></violet-undo-notice>`;
  await customElements.whenDefined("violet-undo-notice");
  await settle();
  return document.querySelector("violet-undo-notice") as VioletUndoNotice;
}

function part(notice: VioletUndoNotice, name: string): HTMLElement | null {
  return notice.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) ?? null;
}

function liveRegion(notice: VioletUndoNotice): HTMLElement | null {
  const alert = part(notice, "alert");
  return alert?.shadowRoot?.querySelector<HTMLElement>('[part="copy"]') ?? null;
}

function dismissButton(notice: VioletUndoNotice): HTMLElement | null {
  const alert = part(notice, "alert");
  return alert?.shadowRoot?.querySelector<HTMLElement>('[part="dismiss-button"]') ?? null;
}

describe("violet-undo-notice", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("defaults to an operable Undo button, not busy and not dismissible", async () => {
    const notice = await renderNotice();
    expect(notice.heading).toBe("");
    expect(notice.message).toBe("");
    expect(notice.undoLabel).toBe("Undo");
    expect(notice.busy).toBe(false);
    expect(notice.dismissible).toBe(false);
    const button = part(notice, "undo-button");
    expect(button?.textContent?.trim()).toBe("Undo");
    expect(button?.hasAttribute("disabled")).toBe(false);
    expect(dismissButton(notice)?.hidden).toBe(true);
  });

  it("shows the heading and message in a polite status region with the Undo button outside it", async () => {
    const notice = await renderNotice(
      'heading="Item archived" message="Moved quarterly report to archive."',
    );
    expect(part(notice, "heading")?.textContent).toBe("Item archived");
    const message = part(notice, "message");
    expect(message?.tagName).toBe("DIV");
    expect(message?.textContent).toBe("Moved quarterly report to archive.");
    const region = liveRegion(notice);
    expect(region?.getAttribute("role")).toBe("status");
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(part(notice, "undo-button")?.getAttribute("slot")).toBe("actions");
  });

  it("hides an empty message and leaves out an empty heading", async () => {
    const notice = await renderNotice();
    expect(part(notice, "message")?.hidden).toBe(true);
    expect(part(notice, "heading")).toBeNull();
  });

  it("fires undo from the undo button, named by undo-label", async () => {
    const notice = await renderNotice('message="Archived 3 todos." undo-label="Undo archive"');
    const onUndo = vi.fn();
    notice.addEventListener("undo", onUndo);
    const button = part(notice, "undo-button");
    expect(button?.textContent?.trim()).toBe("Undo archive");
    button?.click();
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it("ignores undo while busy, keeping the button enabled and focused with a Working description", async () => {
    const notice = await renderNotice('message="Archived 3 todos."');
    const onUndo = vi.fn();
    notice.addEventListener("undo", onUndo);
    const button = part(notice, "undo-button");
    button?.focus();
    expect(notice.shadowRoot?.activeElement).toBe(button);

    notice.busy = true;
    await settle();
    expect(button?.hasAttribute("disabled")).toBe(false);
    expect(notice.shadowRoot?.activeElement).toBe(button);
    expect(button?.querySelector("violet-spinner")).not.toBeNull();
    expect(button?.getAttribute("aria-description")).toBe("Working");
    button?.click();
    expect(onUndo).not.toHaveBeenCalled();

    notice.busy = false;
    await settle();
    expect(button?.querySelector("violet-spinner")).toBeNull();
    expect(button?.hasAttribute("aria-description")).toBe(false);
    button?.click();
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it("fires dismiss once from the host when dismissible, and hides/suppresses it while busy", async () => {
    const notice = await renderNotice('message="Deleted draft." dismissible');
    const targets: (EventTarget | null)[] = [];
    notice.addEventListener("dismiss", (event) => {
      targets.push(event.target);
    });

    const dismiss = dismissButton(notice);
    expect(dismiss?.hidden).toBe(false);
    dismiss?.click();
    expect(targets).toEqual([notice]);

    notice.busy = true;
    await settle();
    expect(dismissButton(notice)?.hidden).toBe(true);
    part(notice, "alert")?.dispatchEvent(
      new CustomEvent("dismiss", { bubbles: true, composed: true }),
    );
    expect(targets).toHaveLength(1);
  });

  it("suppresses dismiss from the inner alert when dismissible is false", async () => {
    const notice = await renderNotice('message="Deleted draft."');
    const onDismiss = vi.fn();
    notice.addEventListener("dismiss", onDismiss);
    part(notice, "alert")?.dispatchEvent(
      new CustomEvent("dismiss", { bubbles: true, composed: true }),
    );
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
