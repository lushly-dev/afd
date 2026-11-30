import { afterEach, describe, expect, it, vi } from "vitest";

import "./violet-error-notice.define";
import type { VioletErrorNotice } from "./violet-error-notice";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function renderNotice(attrs = ""): Promise<VioletErrorNotice> {
  document.body.innerHTML = `<violet-error-notice ${attrs}></violet-error-notice>`;
  await customElements.whenDefined("violet-error-notice");
  await settle();
  return document.querySelector("violet-error-notice") as VioletErrorNotice;
}

function part(notice: VioletErrorNotice, name: string): HTMLElement | null {
  return notice.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) ?? null;
}

function liveRegion(notice: VioletErrorNotice): HTMLElement | null {
  const alert = part(notice, "alert");
  return alert?.shadowRoot?.querySelector<HTMLElement>('[part="copy"]') ?? null;
}

describe("violet-error-notice", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("defaults to no retry and a Retry label", async () => {
    const notice = await renderNotice();
    expect(notice.retryable).toBe(false);
    expect(notice.retryLabel).toBe("Retry");
    expect(notice.busy).toBe(false);
    expect(part(notice, "retry-button")).toBeNull();
  });

  it("shows the message and suggestion in an assertive alert region", async () => {
    const notice = await renderNotice(
      'heading="Could not save" message="The server did not answer." suggestion="Retry in a moment."',
    );
    expect(part(notice, "heading")?.textContent).toBe("Could not save");
    expect(part(notice, "message")?.textContent).toBe("The server did not answer.");
    expect(part(notice, "suggestion")?.textContent).toBe("Retry in a moment.");
    expect(liveRegion(notice)?.getAttribute("role")).toBe("alert");
  });

  it("hides an empty suggestion and leaves out an empty heading", async () => {
    const notice = await renderNotice('message="Failed."');
    expect(part(notice, "suggestion")?.hidden).toBe(true);
    expect(part(notice, "heading")).toBeNull();
  });

  it("fires retry from the retry button, named by retry-label", async () => {
    const notice = await renderNotice('message="Failed." retryable retry-label="Try again"');
    const onRetry = vi.fn();
    notice.addEventListener("retry", onRetry);
    const button = part(notice, "retry-button");
    expect(button?.textContent?.trim()).toBe("Try again");
    button?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("ignores retry while busy, keeping the button enabled and describing it as working", async () => {
    const notice = await renderNotice('message="Failed." retryable busy');
    const onRetry = vi.fn();
    notice.addEventListener("retry", onRetry);
    const button = part(notice, "retry-button");
    expect(button?.hasAttribute("disabled")).toBe(false);
    expect(button?.querySelector("violet-spinner")).not.toBeNull();
    expect(button?.getAttribute("aria-description")).toBe("Working");
    button?.click();
    expect(onRetry).not.toHaveBeenCalled();

    notice.busy = false;
    await settle();
    expect(button?.querySelector("violet-spinner")).toBeNull();
    expect(button?.hasAttribute("aria-description")).toBe(false);
  });
});
